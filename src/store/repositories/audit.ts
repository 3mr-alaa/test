import type { Db, DbClient } from '../db.js';
import { db } from '../db.js';
import { logger } from '../../observability/logger.js';

export const auditRepo = {
  async record(
    entry: {
      actor: string; action: string; entity: string; entityId?: string | null;
      detail?: Record<string, unknown>; ip?: string | null;
    },
    conn: Db | DbClient = db(),
  ): Promise<void> {
    try {
      await conn.query(
        'INSERT INTO audit_log (actor, action, entity, entity_id, detail, ip) VALUES ($1,$2,$3,$4,$5,$6)',
        [entry.actor, entry.action, entry.entity, entry.entityId ?? null,
         JSON.stringify(entry.detail ?? {}), entry.ip ?? null],
      );
    } catch (err) {
      // An audit write must never fail the business operation, but it must be loud.
      logger().error({ err, action: entry.action }, 'failed to write audit log');
    }
  },
};
