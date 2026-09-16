import type { Db, DbClient } from '../db.js';
import { db, withTransaction } from '../db.js';
import type { Batch } from '../types.js';

export const batchesRepo = {
  /** Return the terminal's open batch, creating batch 1 on first use. */
  async currentOpen(terminalPk: string, terminalId: string, conn: Db | DbClient = db()): Promise<Batch> {
    const { rows } = await conn.query(
      `SELECT * FROM batches WHERE terminal_pk = $1 AND status <> 'CLOSED'`, [terminalPk]);
    if (rows[0]) return rows[0] as Batch;

    const { rows: created } = await conn.query(
      `INSERT INTO batches (terminal_pk, terminal_id, batch_number)
       VALUES ($1, $2, COALESCE((SELECT MAX(batch_number) + 1 FROM batches WHERE terminal_pk = $1), 1))
       ON CONFLICT (terminal_pk, batch_number) DO NOTHING
       RETURNING *`,
      [terminalPk, terminalId],
    );
    if (created[0]) return created[0] as Batch;

    const { rows: retry } = await conn.query(
      `SELECT * FROM batches WHERE terminal_pk = $1 AND status <> 'CLOSED'`, [terminalPk]);
    if (!retry[0]) throw new Error(`Unable to open a batch for terminal ${terminalId}`);
    return retry[0] as Batch;
  },

  /** Close the open batch and immediately open the next one. */
  async close(
    terminalPk: string,
    terminalId: string,
    totals: Record<string, unknown>,
  ): Promise<{ closed: Batch; next: Batch }> {
    return withTransaction(async (client) => {
      const { rows } = await client.query(
        `UPDATE batches SET status = 'CLOSED', closed_at = now(), totals = $2::jsonb
         WHERE terminal_pk = $1 AND status <> 'CLOSED' RETURNING *`,
        [terminalPk, JSON.stringify(totals)],
      );
      const closed = rows[0] as Batch;
      if (!closed) throw new Error(`No open batch for terminal ${terminalId}`);

      const { rows: nextRows } = await client.query(
        `INSERT INTO batches (terminal_pk, terminal_id, batch_number) VALUES ($1,$2,$3) RETURNING *`,
        [terminalPk, terminalId, closed.batch_number + 1],
      );
      await client.query('UPDATE terminals SET current_batch = $2 WHERE id = $1',
        [terminalPk, closed.batch_number + 1]);
      return { closed, next: nextRows[0] as Batch };
    });
  },

  async findById(id: string, conn: Db | DbClient = db()): Promise<Batch | null> {
    const { rows } = await conn.query('SELECT * FROM batches WHERE id = $1', [id]);
    return (rows[0] as Batch) ?? null;
  },
};
