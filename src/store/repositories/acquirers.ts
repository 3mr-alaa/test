import type { Db, DbClient } from '../db.js';
import { db } from '../db.js';
import type { Acquirer, BinRoute } from '../types.js';

export const acquirersRepo = {
  async listEnabled(conn: Db | DbClient = db()): Promise<Acquirer[]> {
    const { rows } = await conn.query('SELECT * FROM acquirers WHERE enabled = true ORDER BY code');
    return rows as Acquirer[];
  },
  async listAll(conn: Db | DbClient = db()): Promise<Acquirer[]> {
    const { rows } = await conn.query('SELECT * FROM acquirers ORDER BY code');
    return rows as Acquirer[];
  },
  async findByCode(code: string, conn: Db | DbClient = db()): Promise<Acquirer | null> {
    const { rows } = await conn.query('SELECT * FROM acquirers WHERE code = $1', [code]);
    return (rows[0] as Acquirer) ?? null;
  },
  async upsert(
    input: {
      code: string; name: string; connector: Acquirer['connector'];
      config?: Record<string, unknown>; timeoutMs?: number; enabled?: boolean;
    },
    conn: Db | DbClient = db(),
  ): Promise<Acquirer> {
    const { rows } = await conn.query(
      `INSERT INTO acquirers (code, name, connector, config, timeout_ms, enabled)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name, connector = EXCLUDED.connector, config = EXCLUDED.config,
         timeout_ms = EXCLUDED.timeout_ms, enabled = EXCLUDED.enabled
       RETURNING *`,
      [input.code, input.name, input.connector, JSON.stringify(input.config ?? {}),
       input.timeoutMs ?? 25_000, input.enabled ?? true],
    );
    return rows[0] as Acquirer;
  },
};

export const routesRepo = {
  async listEnabled(conn: Db | DbClient = db()): Promise<BinRoute[]> {
    const { rows } = await conn.query(
      'SELECT * FROM bin_routes WHERE enabled = true ORDER BY priority ASC, length(bin_low) DESC');
    return rows as BinRoute[];
  },
  async create(
    input: {
      binLow: string; binHigh: string; acquirerPk: string;
      scheme?: string | null; currency?: string | null; priority?: number;
    },
    conn: Db | DbClient = db(),
  ): Promise<BinRoute> {
    const { rows } = await conn.query(
      `INSERT INTO bin_routes (bin_low, bin_high, acquirer_pk, scheme, currency, priority)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [input.binLow, input.binHigh, input.acquirerPk, input.scheme ?? null,
       input.currency ?? null, input.priority ?? 100],
    );
    return rows[0] as BinRoute;
  },
  async delete(id: string, conn: Db | DbClient = db()): Promise<void> {
    await conn.query('DELETE FROM bin_routes WHERE id = $1', [id]);
  },
};
