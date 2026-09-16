import type { Db, DbClient } from '../db.js';
import { db } from '../db.js';
import type { Merchant, Terminal, TerminalWithMerchant } from '../types.js';

const SELECT_TERMINAL = `
  SELECT t.*, row_to_json(m) AS merchant_json
  FROM terminals t
  JOIN merchants m ON m.id = t.merchant_pk
`;

function mapRow(row: any): TerminalWithMerchant {
  const { merchant_json, ...terminal } = row;
  return { ...(terminal as Terminal), merchant: merchant_json as Merchant };
}

export const terminalsRepo = {
  async findByTerminalId(terminalId: string, conn: Db | DbClient = db()): Promise<TerminalWithMerchant | null> {
    const { rows } = await conn.query(`${SELECT_TERMINAL} WHERE t.terminal_id = $1`, [terminalId]);
    return rows[0] ? mapRow(rows[0]) : null;
  },

  async findByApiKeyIndex(index: string, conn: Db | DbClient = db()): Promise<TerminalWithMerchant | null> {
    const { rows } = await conn.query(`${SELECT_TERMINAL} WHERE t.api_key_index = $1`, [index]);
    return rows[0] ? mapRow(rows[0]) : null;
  },

  async touchLastSeen(terminalPk: string, conn: Db | DbClient = db()): Promise<void> {
    await conn.query('UPDATE terminals SET last_seen_at = now() WHERE id = $1', [terminalPk]);
  },

  async create(
    input: {
      terminalId: string;
      merchantPk: string;
      serialNumber?: string;
      apiKeyIndex?: string;
      hmacSecretEnc?: string;
      capabilities?: Record<string, unknown>;
      allowedCidrs?: string[];
      requireMac?: boolean;
      requirePin?: boolean;
      maxAmountMinor?: number;
    },
    conn: Db | DbClient = db(),
  ): Promise<TerminalWithMerchant> {
    const { rows } = await conn.query(
      `INSERT INTO terminals
         (terminal_id, merchant_pk, serial_number, api_key_index, hmac_secret_enc,
          capabilities, allowed_cidrs, require_mac, require_pin, max_amount_minor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id`,
      [
        input.terminalId,
        input.merchantPk,
        input.serialNumber ?? '',
        input.apiKeyIndex ?? null,
        input.hmacSecretEnc ?? null,
        JSON.stringify(input.capabilities ?? {}),
        input.allowedCidrs ?? [],
        input.requireMac ?? false,
        input.requirePin ?? false,
        input.maxAmountMinor ?? 100_000_000,
      ],
    );
    const created = await this.findByTerminalId(input.terminalId, conn);
    if (!created) throw new Error(`Terminal ${input.terminalId} vanished after insert (${rows[0]?.id})`);
    return created;
  },

  async setStatus(terminalId: string, status: Terminal['status'], conn: Db | DbClient = db()): Promise<void> {
    await conn.query('UPDATE terminals SET status = $2 WHERE terminal_id = $1', [terminalId, status]);
  },

  async list(limit = 100, offset = 0, conn: Db | DbClient = db()): Promise<TerminalWithMerchant[]> {
    const { rows } = await conn.query(
      `${SELECT_TERMINAL} ORDER BY t.created_at DESC LIMIT $1 OFFSET $2`, [limit, offset]);
    return rows.map(mapRow);
  },
};

export const merchantsRepo = {
  async findByMerchantId(merchantId: string, conn: Db | DbClient = db()): Promise<Merchant | null> {
    const { rows } = await conn.query('SELECT * FROM merchants WHERE merchant_id = $1', [merchantId]);
    return (rows[0] as Merchant) ?? null;
  },
  async create(
    input: { merchantId: string; name: string; mcc?: string; city?: string; currency?: string; countryCode?: string },
    conn: Db | DbClient = db(),
  ): Promise<Merchant> {
    const { rows } = await conn.query(
      `INSERT INTO merchants (merchant_id, name, mcc, city, currency, country_code)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [input.merchantId, input.name, input.mcc ?? '5999', input.city ?? '',
       input.currency ?? '818', input.countryCode ?? '818'],
    );
    return rows[0] as Merchant;
  },
  async list(limit = 100, offset = 0, conn: Db | DbClient = db()): Promise<Merchant[]> {
    const { rows } = await conn.query(
      'SELECT * FROM merchants ORDER BY created_at DESC LIMIT $1 OFFSET $2', [limit, offset]);
    return rows as Merchant[];
  },
};
