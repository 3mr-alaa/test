import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, withTransaction } from './db.js';
import { logger } from '../observability/logger.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Forward-only SQL migrations applied inside a transaction, tracked in
 * schema_migrations. Safe to run on every boot: already-applied files are
 * skipped, and a Postgres advisory lock stops two instances racing.
 */
export async function runMigrations(directory = join(here, 'migrations')): Promise<string[]> {
  await db().query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  const client = await db().connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(918273645)');
    const { rows } = await client.query('SELECT name FROM schema_migrations');
    const done = new Set(rows.map((r) => r.name as string));

    const files = readdirSync(directory).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = readFileSync(join(directory, file), 'utf8');
      logger().info({ migration: file }, 'applying migration');
      await withTransaction(async (txClient) => {
        await txClient.query(sql);
        await txClient.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      });
      applied.push(file);
    }
    if (applied.length === 0) logger().info('database schema is up to date');
  } finally {
    await client.query('SELECT pg_advisory_unlock(918273645)').catch(() => undefined);
    client.release();
  }
  return applied;
}
