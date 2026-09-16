import type { Config } from '../config/index.js';
import type { Processor } from '../core/processor.js';
import type { KeyService } from '../core/key-service.js';
import type { SwitchRequest } from '../core/types.js';
import type { TxnType } from '../store/types.js';

import { IsoMessage } from '../iso8583/message.js';
import { MTI, NETWORK_INFO_CODE } from '../iso8583/spec.js';
import { macInput } from '../iso8583/codec.js';
import { APPROVED, describe } from '../core/response-codes.js';
import { terminalsRepo } from '../store/repositories/terminals.js';
import { errors, toSwitchError } from '../util/errors.js';
import { childLogger } from '../observability/logger.js';
import { isoMessages } from '../observability/metrics.js';
import { hhmmss, mmdd, mmddhhmmss } from '../util/time.js';

/** Map DE 3 (processing code) and the MTI onto the switch's transaction types. */
export function classify(mti: string, processingCode: string): TxnType {
  const txnCode = processingCode.slice(0, 2);
  if (mti === MTI.REVERSAL_REQUEST || mti === MTI.REVERSAL_ADVICE) return 'REVERSAL';
  if (mti === MTI.RECONCILIATION_REQUEST) return 'SETTLEMENT';
  switch (txnCode) {
    case '00': return mti === MTI.FINANCIAL_ADVICE ? 'CAPTURE' : 'PURCHASE';
    case '01': return 'CASH_ADVANCE';
    case '02': return 'VOID';
    case '03': return 'PREAUTH';
    case '09': return 'PURCHASE_CASHBACK';
    case '20':
    case '22': return 'REFUND';
    case '30':
    case '31': return 'BALANCE_INQUIRY';
    case '92': return 'SETTLEMENT';
    default:
      throw errors.invalidTransaction(`Unsupported processing code ${processingCode}`);
  }
}

/** DE 54 additional amounts: account(2) amount-type(2) currency(3) sign(1) amount(12). */
export function parseAdditionalAmount(de54: string | undefined): number {
  if (!de54 || de54.length < 20) return 0;
  const amount = de54.slice(8, 20);
  return /^\d{12}$/.test(amount) ? Number(amount) : 0;
}

export function buildAdditionalAmount(currency: string, amountMinor: number, accountType = '00', amountType = '40'): string {
  return `${accountType}${amountType}${currency}C${String(amountMinor).padStart(12, '0')}`;
}

/** TLV used in DE 48 for key exchange: TAG(2) + LLL(3) + VALUE. */
export function encodeTlv(entries: Record<string, string>): string {
  return Object.entries(entries)
    .map(([tag, value]) => `${tag}${String(value.length).padStart(3, '0')}${value}`)
    .join('');
}

export function decodeTlv(data: string): Record<string, string> {
  const out: Record<string, string> = {};
  let cursor = 0;
  while (cursor + 5 <= data.length) {
    const tag = data.slice(cursor, cursor + 2);
    const length = Number(data.slice(cursor + 2, cursor + 5));
    if (!Number.isInteger(length) || cursor + 5 + length > data.length) break;
    out[tag] = data.slice(cursor + 5, cursor + 5 + length);
    cursor += 5 + length;
  }
  return out;
}

export interface IsoHandlerDeps {
  config: Config;
  processor: Processor;
  keyService: KeyService;
}

/**
 * Translates inbound ISO 8583 terminal messages into switch requests and the
 * results back into responses. Every inbound message produces exactly one
 * response — a terminal that is left waiting will time out and reverse.
 */
export class IsoHandler {
  constructor(private readonly deps: IsoHandlerDeps) {}

  async handle(request: IsoMessage, ctx: { remoteAddress?: string }): Promise<IsoMessage> {
    isoMessages.inc({ mti: request.mti, direction: 'in' });
    try {
      switch (request.mti) {
        case MTI.NETWORK_REQUEST:
          return await this.handleNetwork(request);
        case MTI.AUTH_REQUEST:
        case MTI.FINANCIAL_REQUEST:
        case MTI.FINANCIAL_ADVICE:
        case MTI.REVERSAL_REQUEST:
        case MTI.REVERSAL_ADVICE:
        case MTI.RECONCILIATION_REQUEST:
          return await this.handleFinancial(request, ctx);
        default:
          return request.toResponse('12');
      }
    } catch (err) {
      const switchErr = toSwitchError(err);
      childLogger({ mti: request.mti }).warn({ err: switchErr }, 'iso request failed');
      const response = request.toResponse(switchErr.responseCode);
      response.set(63, switchErr.code);
      return response;
    }
  }

  private async handleNetwork(request: IsoMessage): Promise<IsoMessage> {
    const code = request.get(70) ?? NETWORK_INFO_CODE.ECHO;
    const response = request.toResponse(APPROVED, [7, 11, 12, 13, 37, 41, 70]);
    response.set(7, mmddhhmmss());

    if (code === NETWORK_INFO_CODE.KEY_EXCHANGE || code === NETWORK_INFO_CODE.LOGON) {
      const terminalId = request.get(41);
      if (!terminalId) {
        response.set(39, '30');
        return response;
      }
      const terminal = await terminalsRepo.findByTerminalId(terminalId);
      if (!terminal || terminal.status !== 'ACTIVE') {
        response.set(39, '62');
        return response;
      }
      await terminalsRepo.touchLastSeen(terminal.id);

      if (code === NETWORK_INFO_CODE.KEY_EXCHANGE) {
        if (!this.deps.keyService.enabled) {
          response.set(39, '96');
          return response;
        }
        const keys = await this.deps.keyService.exchangeSessionKeys(terminal);
        response.set(48, encodeTlv({
          TP: keys.tpk.cryptogram,
          TC: keys.tpk.kcv,
          TK: keys.tak.cryptogram,
          KC: keys.tak.kcv,
          MK: keys.tmkKcv,
        }));
      }
    }
    return response;
  }

  private async handleFinancial(request: IsoMessage, ctx: { remoteAddress?: string }): Promise<IsoMessage> {
    const terminalId = request.get(41);
    if (!terminalId) throw errors.formatError('DE 41 (terminal id) is mandatory');

    const terminal = await terminalsRepo.findByTerminalId(terminalId);
    if (!terminal) throw errors.unauthorized(`Unknown terminal ${terminalId}`);

    // Message authentication, when the terminal or the switch requires it.
    if (terminal.require_mac || this.deps.config.ISO_REQUIRE_MAC) {
      const mac = request.get(128) ?? request.get(64);
      if (!mac) throw errors.securityViolation('MAC is required for this terminal');
      const ok = await this.deps.keyService.verifyTerminalMac(terminal, macInput(request), mac);
      if (!ok) throw errors.securityViolation('MAC verification failed');
    }
    await terminalsRepo.touchLastSeen(terminal.id);

    const processingCode = request.get(3) ?? '000000';
    const txnType = classify(request.mti, processingCode);
    const de4 = request.get(4);
    const totalAmount = de4 ? Number(de4) : 0;
    const cashback = txnType === 'PURCHASE_CASHBACK' ? parseAdditionalAmount(request.get(54)) : 0;

    const original = request.get(90);
    const switchRequest: SwitchRequest = {
      channel: 'ISO8583',
      txnType,
      terminalId,
      stan: request.get(11) ?? '',
      rrn: request.get(37),
      amountMinor: Math.max(totalAmount - cashback, 0),
      cashbackMinor: cashback,
      currency: request.get(49) ?? this.deps.config.DEFAULT_CURRENCY,
      pan: request.get(2),
      track2: request.get(35),
      expiry: request.get(14),
      entryMode: request.get(22),
      posConditionCode: request.get(25),
      pinBlock: request.get(52),
      emvData: request.get(55),
      originalStan: original ? original.slice(4, 10) : undefined,
      originalRrn: txnType === 'VOID' || txnType === 'REVERSAL' ? request.get(62) : undefined,
      reference: request.get(62),
      localDate: request.get(13),
      localTime: request.get(12),
      mti: request.mti,
      processingCode,
      clientIp: ctx.remoteAddress,
    };

    const result = await this.deps.processor.process(switchRequest);

    const response = request.toResponse(result.responseCode);
    response.set(7, mmddhhmmss());
    response.set(12, request.get(12) ?? hhmmss());
    response.set(13, request.get(13) ?? mmdd());
    response.set(37, result.rrn);
    response.set(39, result.responseCode);
    if (result.authCode) response.set(38, result.authCode);
    if (result.emvResponse) response.set(55, result.emvResponse);
    if (result.balanceMinor != null) {
      response.set(54, buildAdditionalAmount(result.currency, result.balanceMinor));
    }
    if (result.batchNumber != null) response.set(60, String(result.batchNumber).padStart(6, '0'));
    response.set(63, describe(result.responseCode).slice(0, 40));

    // Sensitive elements are never echoed back to the terminal.
    response.unset(2);
    response.unset(35);
    response.unset(52);
    response.unset(14);

    if (terminal.require_mac || this.deps.config.ISO_REQUIRE_MAC) {
      const mac = await this.deps.keyService.computeTerminalMac(terminal, macInput(response));
      if (mac) response.set(128, mac);
    }
    return response;
  }
}
