import type { Hsm } from '../security/hsm.js';
import { keysRepo } from '../store/repositories/keys.js';
import { auditRepo } from '../store/repositories/audit.js';
import { errors } from '../util/errors.js';
import { childLogger } from '../observability/logger.js';
import type { TerminalWithMerchant } from '../store/types.js';

export interface SessionKeys {
  tpk: { cryptogram: string; kcv: string };
  tak: { cryptogram: string; kcv: string };
  tmkKcv: string;
}

/**
 * Terminal key management.
 *
 * Hierarchy: the Terminal Master Key (TMK) is injected during deployment under
 * dual control and never changes over the wire. On every logon the switch mints
 * fresh session keys — TPK (PIN encryption) and TAK (message authentication) —
 * and returns them encrypted under the TMK. Clear key material exists only
 * inside the HSM boundary.
 */
export class KeyService {
  constructor(private readonly hsm: Hsm | null) {}

  get enabled(): boolean {
    return this.hsm !== null;
  }

  /** Install or replace a terminal master key. Admin/key-ceremony operation. */
  async installTmk(terminal: TerminalWithMerchant, actor: string): Promise<{ kcv: string }> {
    if (!this.hsm) throw errors.systemError('No HSM configured — set LMK to enable key management');
    const { wrapped, kcv } = await this.hsm.generateKey('TMK');
    await keysRepo.rotate(terminal.id, 'TMK', wrapped, kcv);
    await auditRepo.record({
      actor, action: 'tmk.install', entity: 'terminal', entityId: terminal.terminal_id, detail: { kcv },
    });
    return { kcv };
  }

  /**
   * Import a TMK that was generated elsewhere (for example inside the vendor's
   * key-loading device) and delivered as a clear-key component set. The caller
   * supplies components that are XORed together, never a single clear key.
   */
  async importTmkComponents(
    terminal: TerminalWithMerchant,
    componentsHex: string[],
    actor: string,
  ): Promise<{ kcv: string }> {
    if (!this.hsm) throw errors.systemError('No HSM configured');
    if (componentsHex.length < 2) {
      throw errors.invalidTransaction('At least two key components are required (dual control)');
    }
    const length = componentsHex[0]!.length;
    if (!componentsHex.every((c) => /^[0-9A-Fa-f]+$/.test(c) && c.length === length && (length === 32 || length === 48))) {
      throw errors.formatError('Components must be 32 or 48 hex characters and all the same length');
    }
    const combined = componentsHex.reduce<Buffer>((acc, hex) => {
      const buf = Buffer.from(hex, 'hex');
      const out = Buffer.alloc(buf.length);
      for (let i = 0; i < buf.length; i++) out[i] = acc[i]! ^ buf[i]!;
      return out;
    }, Buffer.alloc(length / 2));

    try {
      const { wrapKey, keyCheckValue, fixParity } = await import('../security/des.js');
      const { config } = await import('../config/index.js');
      const lmk = config().lmk;
      if (!lmk) throw errors.systemError('No LMK configured');
      const key = fixParity(combined);
      const wrapped = wrapKey(lmk, key);
      const kcv = keyCheckValue(key);
      key.fill(0);
      await keysRepo.rotate(terminal.id, 'TMK', wrapped, kcv);
      await auditRepo.record({
        actor, action: 'tmk.import', entity: 'terminal', entityId: terminal.terminal_id,
        detail: { kcv, components: componentsHex.length },
      });
      return { kcv };
    } finally {
      combined.fill(0);
    }
  }

  /** Logon / key exchange: issue fresh TPK and TAK under the terminal's TMK. */
  async exchangeSessionKeys(terminal: TerminalWithMerchant): Promise<SessionKeys> {
    if (!this.hsm) throw errors.systemError('No HSM configured — set LMK to enable key management');
    const tmk = await keysRepo.getActive(terminal.id, 'TMK');
    if (!tmk) {
      throw errors.securityViolation(
        'Terminal has no master key installed — complete key injection before logon',
      );
    }

    const [tpk, tak] = await Promise.all([
      this.hsm.generateKey('TPK'),
      this.hsm.generateKey('TAK'),
    ]);
    const [tpkExport, takExport] = await Promise.all([
      this.hsm.exportKeyUnderTmk(tpk.wrapped, tmk.wrapped_key),
      this.hsm.exportKeyUnderTmk(tak.wrapped, tmk.wrapped_key),
    ]);

    await keysRepo.rotate(terminal.id, 'TPK', tpk.wrapped, tpk.kcv);
    await keysRepo.rotate(terminal.id, 'TAK', tak.wrapped, tak.kcv);

    childLogger({ terminalId: terminal.terminal_id }).info(
      { tpkKcv: tpk.kcv, takKcv: tak.kcv }, 'session keys issued');
    await auditRepo.record({
      actor: terminal.terminal_id, action: 'keys.exchange', entity: 'terminal',
      entityId: terminal.terminal_id, detail: { tpkKcv: tpk.kcv, takKcv: tak.kcv },
    });

    return {
      tpk: { cryptogram: tpkExport.cryptogram, kcv: tpk.kcv },
      tak: { cryptogram: takExport.cryptogram, kcv: tak.kcv },
      tmkKcv: tmk.kcv,
    };
  }

  /** Verify a MAC carried in DE 64/128 under the terminal's active TAK. */
  async verifyTerminalMac(terminal: TerminalWithMerchant, data: Buffer, macHex: string): Promise<boolean> {
    if (!this.hsm) return true;
    const tak = await keysRepo.getActive(terminal.id, 'TAK');
    if (!tak) return false;
    return this.hsm.verifyMac(tak.wrapped_key, data, macHex);
  }

  async computeTerminalMac(terminal: TerminalWithMerchant, data: Buffer): Promise<string | null> {
    if (!this.hsm) return null;
    const tak = await keysRepo.getActive(terminal.id, 'TAK');
    if (!tak) return null;
    return this.hsm.computeMac(tak.wrapped_key, data);
  }
}
