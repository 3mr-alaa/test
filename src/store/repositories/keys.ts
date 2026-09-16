import type { Db, DbClient } from '../db.js';
import { db, withTransaction } from '../db.js';
import type { TerminalKey } from '../types.js';

export const keysRepo = {
  async getActive(
    terminalPk: string,
    keyType: TerminalKey['key_type'],
    conn: Db | DbClient = db(),
  ): Promise<TerminalKey | null> {
    const { rows } = await conn.query(
      `SELECT * FROM terminal_keys
       WHERE terminal_pk = $1 AND key_type = $2 AND status = 'ACTIVE'`,
      [terminalPk, keyType],
    );
    return (rows[0] as TerminalKey) ?? null;
  },

  /** Retire the current key and install a new one atomically. */
  async rotate(
    terminalPk: string,
    keyType: TerminalKey['key_type'],
    wrappedKey: string,
    kcv: string,
  ): Promise<TerminalKey> {
    return withTransaction(async (client) => {
      const { rows: existing } = await client.query(
        `SELECT COALESCE(MAX(version), 0) AS version FROM terminal_keys
         WHERE terminal_pk = $1 AND key_type = $2`,
        [terminalPk, keyType],
      );
      const nextVersion = Number(existing[0]?.version ?? 0) + 1;
      await client.query(
        `UPDATE terminal_keys SET status = 'RETIRED', retired_at = now()
         WHERE terminal_pk = $1 AND key_type = $2 AND status = 'ACTIVE'`,
        [terminalPk, keyType],
      );
      const { rows } = await client.query(
        `INSERT INTO terminal_keys (terminal_pk, key_type, wrapped_key, kcv, version)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [terminalPk, keyType, wrappedKey, kcv, nextVersion],
      );
      return rows[0] as TerminalKey;
    });
  },
};
