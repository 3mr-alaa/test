import { randomBytes } from 'node:crypto';
import type { Db, DbClient } from '../db.js';
import { db } from '../db.js';
import type { CardRecord } from '../types.js';
import type { CryptoService } from '../../security/crypto.js';
import { detectScheme, maskPan } from '../../util/pan.js';

/**
 * Card vault. The PAN is stored encrypted (AES-256-GCM) and indexed by a keyed
 * blind index so the same card maps to the same token without the table ever
 * being searchable by raw PAN. Set STORE_PAN=false to keep tokens and masked
 * PANs only, which takes the vault out of PCI scope entirely.
 */
export function makeVaultRepo(crypto: CryptoService, storePan: boolean) {
  return {
    async tokenize(
      pan: string,
      expiry: string | undefined,
      conn: Db | DbClient = db(),
    ): Promise<CardRecord> {
      const panIndex = crypto.blindIndex(pan, 'pan');
      const existing = await conn.query('SELECT token, pan_masked, first6, last4, scheme FROM card_vault WHERE pan_index = $1', [panIndex]);
      if (existing.rows[0]) {
        await conn.query('UPDATE card_vault SET last_used_at = now() WHERE pan_index = $1', [panIndex]);
        return existing.rows[0] as CardRecord;
      }

      const token = `tok_${randomBytes(16).toString('base64url')}`;
      const record: CardRecord = {
        token,
        pan_masked: maskPan(pan),
        first6: pan.slice(0, 6),
        last4: pan.slice(-4),
        scheme: detectScheme(pan),
      };
      await conn.query(
        `INSERT INTO card_vault (token, pan_index, pan_enc, pan_masked, first6, last4, scheme, expiry_enc)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (pan_index) DO UPDATE SET last_used_at = now()`,
        [
          token,
          panIndex,
          storePan ? crypto.encrypt(pan, 'card-vault') : null,
          record.pan_masked,
          record.first6,
          record.last4,
          record.scheme,
          storePan && expiry ? crypto.encrypt(expiry, 'card-vault') : null,
        ],
      );
      const { rows } = await conn.query(
        'SELECT token, pan_masked, first6, last4, scheme FROM card_vault WHERE pan_index = $1', [panIndex]);
      return rows[0] as CardRecord;
    },

    async find(token: string, conn: Db | DbClient = db()): Promise<CardRecord | null> {
      const { rows } = await conn.query(
        'SELECT token, pan_masked, first6, last4, scheme FROM card_vault WHERE token = $1', [token]);
      return (rows[0] as CardRecord) ?? null;
    },

    /**
     * Detokenise for the sole purpose of building an acquirer request. Callers
     * must never log, return or persist the result.
     */
    async detokenize(token: string, conn: Db | DbClient = db()): Promise<{ pan: string; expiry?: string } | null> {
      const { rows } = await conn.query('SELECT pan_enc, expiry_enc FROM card_vault WHERE token = $1', [token]);
      const row = rows[0];
      if (!row?.pan_enc) return null;
      return {
        pan: crypto.decryptToString(row.pan_enc, 'card-vault'),
        expiry: row.expiry_enc ? crypto.decryptToString(row.expiry_enc, 'card-vault') : undefined,
      };
    },

    /** Data-retention job: drop PAN ciphertext once the retention window passes. */
    async purgeExpiredPans(retentionDays: number, conn: Db | DbClient = db()): Promise<number> {
      const { rowCount } = await conn.query(
        `UPDATE card_vault SET pan_enc = NULL, expiry_enc = NULL
         WHERE pan_enc IS NOT NULL AND last_used_at < now() - ($1 || ' days')::interval`,
        [retentionDays],
      );
      return rowCount ?? 0;
    },
  };
}

export type VaultRepo = ReturnType<typeof makeVaultRepo>;
