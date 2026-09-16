import pg from 'pg';
import { logger } from '../observability/logger.js';
import type { Config } from '../config/index.js';

const { Pool, types } = pg;

// Keep BIGINT (amounts in minor units) as a JS number — safe below 2^53, and the
// switch rejects anything anywhere near that in validation.
types.setTypeParser(20, (value: string) => Number(value));
// NUMERIC as number for aggregate totals.
types.setTypeParser(1700, (value: string) => Number(value));
// DATE as a plain YYYY-MM-DD string: business dates are calendar days, not instants.
types.setTypeParser(1082, (value: string) => value);

export type Db = pg.Pool;
export type DbClient = pg.PoolClient;

let pool: pg.Pool | undefined;

export function createPool(cfg: Config): pg.Pool {
  const p = new Pool({
    connectionString: cfg.DATABASE_URL,
    max: cfg.DB_POOL_MAX,
    min: cfg.DB_POOL_MIN,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: cfg.DB_STATEMENT_TIMEOUT_MS,
    application_name: `payment-switch/${cfg.SWITCH_ID}`,
    ...(cfg.DB_SSL ? { ssl: { rejectUnauthorized: cfg.DB_SSL_REJECT_UNAUTHORIZED } } : {}),
  });
  p.on('error', (err) => logger().error({ err }, 'idle postgres client error'));
  pool = p;
  return p;
}

export function db(): pg.Pool {
  if (!pool) throw new Error('Database pool is not initialised');
  return pool;
}

export function setPoolForTests(p: pg.Pool | undefined): void {
  pool = p;
}

/** Run a unit of work inside a transaction, with automatic rollback on throw. */
export async function withTransaction<T>(fn: (client: DbClient) => Promise<T>, p: pg.Pool = db()): Promise<T> {
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      logger().error({ err: rollbackErr }, 'rollback failed');
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Advisory lock keyed by an arbitrary string. Used to serialise concurrent work
 * on the same transaction (for example a reversal racing a late response).
 */
export async function withAdvisoryLock<T>(key: string, fn: () => Promise<T>, p: pg.Pool = db()): Promise<T> {
  const hash = hashKey(key);
  const client = await p.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [hash]);
    return await fn();
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [hash]);
    } finally {
      client.release();
    }
  }
}

function hashKey(key: string): number {
  // FNV-1a folded into a signed 32-bit integer for pg_advisory_lock(int).
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash | 0;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}
