import { createHash } from 'node:crypto';
import type { Config } from '../config/index.js';
import type { AcquirerRegistry } from '../connectors/registry.js';
import type { AcquirerRequest } from '../connectors/types.js';
import type { Hsm } from '../security/hsm.js';
import type { KeyValueStore } from '../store/redis.js';
import type { VaultRepo } from '../store/repositories/vault.js';
import type { Router } from './router.js';
import type { SwitchRequest, SwitchResult } from './types.js';
import type { Transaction, TerminalWithMerchant, TxnType } from '../store/types.js';

import { APPROVED, describe, isApproved, requiresReversal } from './response-codes.js';
import { batchesRepo } from '../store/repositories/batches.js';
import { keysRepo } from '../store/repositories/keys.js';
import { terminalsRepo } from '../store/repositories/terminals.js';
import { txnRepo } from '../store/repositories/transactions.js';
import { withTransaction } from '../store/db.js';
import { childLogger } from '../observability/logger.js';
import { errorsTotal, txnDuration, txnTotal } from '../observability/metrics.js';
import { SwitchError, errors, toSwitchError } from '../util/errors.js';
import { generateAuthCode, generateRrn } from '../util/id.js';
import { detectScheme, isExpired, luhnCheck, maskPan, parseTrack2 } from '../util/pan.js';
import { businessDate, hhmmss, mmdd } from '../util/time.js';
import { toResult } from './types.js';

export interface ProcessorDeps {
  config: Config;
  registry: AcquirerRegistry;
  router: Router;
  vault: VaultRepo;
  hsm: Hsm | null;
  kv: KeyValueStore;
}

const PROCESSING_CODES: Record<TxnType, string> = {
  PURCHASE: '000000',
  PURCHASE_CASHBACK: '090000',
  CASH_ADVANCE: '010000',
  REFUND: '200000',
  VOID: '020000',
  REVERSAL: '000000',
  PREAUTH: '030000',
  CAPTURE: '000000',
  BALANCE_INQUIRY: '310000',
  SETTLEMENT: '920000',
};

/** Card data recovered for a request. `pan` never leaves this process boundary. */
interface CardData {
  pan: string;
  expiry?: string;
  track2?: string;
  scheme: string;
  masked: string;
  token: string;
}

export class Processor {
  constructor(private readonly deps: ProcessorDeps) {}

  // =========================================================================
  // Entry point
  // =========================================================================
  async process(request: SwitchRequest): Promise<SwitchResult> {
    const log = childLogger({ terminalId: request.terminalId, stan: request.stan, txnType: request.txnType });
    const stopTimer = txnDuration.startTimer({ type: request.txnType, channel: request.channel });
    const startedAt = Date.now();

    try {
      const terminal = await this.authoriseTerminal(request);

      // A replayed Idempotency-Key returns the original outcome rather than a
      // second authorisation against the card.
      if (request.idempotencyKey) {
        const previous = await txnRepo.findByIdempotencyKey(request.terminalId, request.idempotencyKey);
        if (previous) {
          log.info({ txnId: previous.id }, 'idempotent replay served from store');
          return toResult(previous, describe(previous.response_code));
        }
      }

      switch (request.txnType) {
        case 'VOID':
          return await this.processVoid(request, terminal, startedAt);
        case 'REVERSAL':
          return await this.processReversalRequest(request, terminal, startedAt);
        case 'SETTLEMENT':
          return await this.processSettlement(request, terminal, startedAt);
        default:
          return await this.processFinancial(request, terminal, startedAt);
      }
    } catch (err) {
      const switchErr = toSwitchError(err);
      errorsTotal.inc({ code: switchErr.code, channel: request.channel });
      log.warn({ err: switchErr, code: switchErr.code }, 'transaction rejected');
      throw switchErr;
    } finally {
      stopTimer();
    }
  }

  // =========================================================================
  // Terminal / request validation
  // =========================================================================
  private async authoriseTerminal(request: SwitchRequest): Promise<TerminalWithMerchant> {
    const terminal = await terminalsRepo.findByTerminalId(request.terminalId);
    if (!terminal) throw errors.unauthorized(`Unknown terminal ${request.terminalId}`);
    if (terminal.status !== 'ACTIVE') throw errors.terminalDisabled(`Terminal is ${terminal.status}`);
    if (terminal.merchant.status !== 'ACTIVE') {
      throw errors.terminalDisabled(`Merchant is ${terminal.merchant.status}`);
    }
    if (!/^\d{6}$/.test(request.stan)) throw errors.formatError('STAN must be 6 digits');
    return terminal;
  }

  private validateAmount(request: SwitchRequest, terminal: TerminalWithMerchant): void {
    const total = request.amountMinor + (request.cashbackMinor ?? 0);
    if (!Number.isInteger(request.amountMinor) || request.amountMinor < 0) {
      throw errors.invalidAmount('Amount must be a non-negative integer in minor units');
    }
    if (request.txnType !== 'BALANCE_INQUIRY' && total <= 0) {
      throw errors.invalidAmount('Amount must be greater than zero');
    }
    if (total > this.deps.config.MAX_TXN_AMOUNT_MINOR) {
      throw errors.invalidAmount('Amount exceeds the switch ceiling');
    }
    if (total > terminal.max_amount_minor) {
      throw errors.invalidAmount('Amount exceeds the terminal limit');
    }
    if (!/^\d{3}$/.test(request.currency)) {
      throw errors.formatError('Currency must be a 3-digit ISO 4217 numeric code');
    }
  }

  private async resolveCard(request: SwitchRequest): Promise<CardData> {
    let pan = request.pan;
    let expiry = request.expiry;
    let track2 = request.track2;

    if (!pan && track2) {
      const parsed = parseTrack2(track2);
      pan = parsed.pan;
      expiry = expiry ?? parsed.expiry;
    }
    if (!pan && request.cardToken) {
      const stored = await this.deps.vault.detokenize(request.cardToken);
      if (!stored) throw errors.invalidCard('Unknown or expired card token');
      pan = stored.pan;
      expiry = expiry ?? stored.expiry;
    }
    if (!pan) throw errors.invalidCard('No card data supplied (pan, track2 or cardToken required)');
    if (!luhnCheck(pan)) throw errors.invalidCard('PAN failed the Luhn check');
    if (expiry && isExpired(expiry)) throw errors.expiredCard();

    const card = await this.deps.vault.tokenize(pan, expiry);
    return {
      pan,
      expiry,
      track2,
      scheme: card.scheme,
      masked: card.pan_masked,
      token: card.token,
    };
  }

  // =========================================================================
  // Purchase / refund / cash advance / balance inquiry / pre-auth / capture
  // =========================================================================
  private async processFinancial(
    request: SwitchRequest,
    terminal: TerminalWithMerchant,
    startedAt: number,
  ): Promise<SwitchResult> {
    this.validateAmount(request, terminal);
    const card = await this.resolveCard(request);
    const log = childLogger({
      terminalId: terminal.terminal_id, stan: request.stan, pan: card.masked, txnType: request.txnType,
    });

    if (terminal.require_pin && !request.pinBlock && request.txnType !== 'BALANCE_INQUIRY') {
      throw errors.invalidTransaction('This terminal is configured to require online PIN');
    }

    const batch = await batchesRepo.currentOpen(terminal.id, terminal.terminal_id);
    const rrn = request.rrn ?? generateRrn();
    const now = new Date();

    const txn = await txnRepo.insertPending({
      rrn,
      stan: request.stan,
      channel: request.channel,
      mti: request.mti ?? null,
      processingCode: request.processingCode ?? PROCESSING_CODES[request.txnType],
      txnType: request.txnType,
      terminalPk: terminal.id,
      terminalId: terminal.terminal_id,
      merchantPk: terminal.merchant.id,
      merchantId: terminal.merchant.merchant_id,
      amountMinor: request.amountMinor,
      cashbackMinor: request.cashbackMinor ?? 0,
      currency: request.currency,
      cardToken: card.token,
      panMasked: card.masked,
      cardScheme: card.scheme,
      entryMode: request.entryMode ?? '000',
      batchId: batch.id,
      idempotencyKey: request.idempotencyKey ?? null,
      requestHash: request.requestHash ?? hashRequest(request),
      localDate: request.localDate ?? mmdd(now),
      localTime: request.localTime ?? hhmmss(now),
      businessDate: businessDate(now),
      additional: {
        reference: request.reference,
        invoiceNumber: request.invoiceNumber,
        clientIp: request.clientIp,
        ...(request.additional ?? {}),
      },
    });
    await txnRepo.addEvent(txn.id, 'received', { channel: request.channel, amount: request.amountMinor });

    return this.dispatchToAcquirer({ txn, card, request, terminal, startedAt, log, batchNumber: batch.batch_number });
  }

  /** Route, translate PIN, send, fail over, and settle the outcome on the row. */
  private async dispatchToAcquirer(args: {
    txn: Transaction;
    card: CardData;
    request: SwitchRequest;
    terminal: TerminalWithMerchant;
    startedAt: number;
    log: ReturnType<typeof childLogger>;
    batchNumber?: number;
  }): Promise<SwitchResult> {
    const { txn, card, request, terminal, startedAt, log } = args;
    const candidates = this.deps.router.candidates(card.pan, request.currency);
    if (candidates.length === 0) {
      return this.finalise(txn, '92', startedAt, { batchNumber: args.batchNumber });
    }

    let lastError: SwitchError | undefined;

    for (const candidate of candidates) {
      const entry = this.deps.registry.get(candidate.acquirerPk);
      if (!entry) continue;
      await txnRepo.setAcquirer(txn.id, entry.acquirer.id, entry.acquirer.code);

      const acquirerRequest = await this.buildAcquirerRequest({ txn, card, request, terminal, acquirerConfig: entry.acquirer.config });

      try {
        await txnRepo.addEvent(txn.id, 'acquirer.request', { acquirer: entry.acquirer.code });
        const response = await this.deps.registry.dispatch(entry.acquirer.id, acquirerRequest, 'send');
        await txnRepo.addEvent(txn.id, 'acquirer.response', {
          acquirer: entry.acquirer.code, responseCode: response.responseCode,
        });

        const approved = isApproved(response.responseCode);
        const completed = await txnRepo.complete(txn.id, {
          status: approved ? 'APPROVED' : 'DECLINED',
          responseCode: response.responseCode,
          responseMessage: describe(response.responseCode),
          authCode: response.authCode ?? (approved ? generateAuthCode() : null),
          acquirerPk: entry.acquirer.id,
          acquirerCode: entry.acquirer.code,
          acquirerRef: response.acquirerRef ?? null,
          emvResponse: response.emvResponse ?? null,
          latencyMs: Date.now() - startedAt,
          additional: response.balanceMinor != null ? { balanceMinor: response.balanceMinor } : {},
        });

        txnTotal.inc({
          type: txn.txn_type, channel: txn.channel, response_code: response.responseCode,
          acquirer: entry.acquirer.code, scheme: card.scheme,
        });

        return toResult(completed, describe(response.responseCode), {
          balanceMinor: response.balanceMinor ?? null,
          batchNumber: args.batchNumber ?? null,
        });
      } catch (err) {
        lastError = toSwitchError(err);
        log.warn({ err: lastError, acquirer: entry.acquirer.code }, 'acquirer attempt failed');
        await txnRepo.addEvent(txn.id, 'acquirer.error', {
          acquirer: entry.acquirer.code, code: lastError.code, message: lastError.message,
        });

        // A timeout means the acquirer may have authorised the card even though
        // we never saw the answer: the money must be released with a reversal,
        // and the transaction must NOT be retried on another acquirer.
        if (lastError.code === 'ACQUIRER_TIMEOUT') {
          if (this.deps.config.AUTO_REVERSAL_ENABLED) {
            await txnRepo.scheduleReversal(txn.id, 'ACQUIRER_TIMEOUT');
            await txnRepo.addEvent(txn.id, 'reversal.scheduled', { reason: 'ACQUIRER_TIMEOUT' });
          }
          return this.finalise(txn, '68', startedAt, {
            status: 'TIMEOUT', acquirerCode: entry.acquirer.code, batchNumber: args.batchNumber,
          });
        }
        // Connection refused / circuit open: nothing reached the acquirer, so
        // failing over to the next candidate is safe.
      }
    }

    if (this.deps.config.STANDIN_ENABLED
        && txn.amount_minor <= this.deps.config.STANDIN_MAX_AMOUNT_MINOR
        && (txn.txn_type === 'PURCHASE' || txn.txn_type === 'PURCHASE_CASHBACK')) {
      log.warn({ txnId: txn.id }, 'approving under stand-in policy');
      const completed = await txnRepo.complete(txn.id, {
        status: 'APPROVED',
        responseCode: APPROVED,
        responseMessage: 'Approved (stand-in)',
        authCode: generateAuthCode(),
        latencyMs: Date.now() - startedAt,
        additional: { standIn: true },
      });
      await txnRepo.addEvent(txn.id, 'standin.approved', {});
      txnTotal.inc({
        type: txn.txn_type, channel: txn.channel, response_code: APPROVED,
        acquirer: 'STANDIN', scheme: card.scheme,
      });
      return toResult(completed, 'Approved (stand-in)', { batchNumber: args.batchNumber ?? null });
    }

    return this.finalise(txn, lastError?.responseCode ?? '91', startedAt, { batchNumber: args.batchNumber });
  }

  private async buildAcquirerRequest(args: {
    txn: Transaction;
    card: CardData;
    request: SwitchRequest;
    terminal: TerminalWithMerchant;
    acquirerConfig: Record<string, unknown>;
  }): Promise<AcquirerRequest> {
    const { txn, card, request, terminal, acquirerConfig } = args;
    const pinBlock = await this.translatePin(request.pinBlock, card.pan, terminal, acquirerConfig);

    return {
      txnId: txn.id,
      rrn: txn.rrn,
      stan: txn.stan,
      txnType: txn.txn_type,
      processingCode: txn.processing_code ?? PROCESSING_CODES[txn.txn_type],
      amountMinor: txn.amount_minor,
      cashbackMinor: txn.cashback_minor,
      currency: txn.currency,
      pan: card.pan,
      expiry: card.expiry,
      track2: card.track2,
      entryMode: txn.entry_mode ?? '000',
      posConditionCode: request.posConditionCode ?? '00',
      pinBlock,
      emvData: request.emvData,
      terminalId: terminal.terminal_id,
      merchantId: terminal.merchant.merchant_id,
      merchantName: `${terminal.merchant.name} ${terminal.merchant.city}`.trim(),
      mcc: terminal.merchant.mcc,
      localDate: txn.local_date ?? mmdd(),
      localTime: txn.local_time ?? hhmmss(),
      originalRrn: request.originalRrn,
      originalStan: request.originalStan,
      reference: request.reference,
    };
  }

  /**
   * Re-encrypt the PIN block from the terminal PIN key to the acquirer zone PIN
   * key. When the acquirer shares the terminal's key domain (or no HSM is
   * configured in development) the block is passed through untouched.
   */
  private async translatePin(
    pinBlock: string | undefined,
    pan: string,
    terminal: TerminalWithMerchant,
    acquirerConfig: Record<string, unknown>,
  ): Promise<string | undefined> {
    if (!pinBlock) return undefined;
    if (!/^[0-9A-Fa-f]{16}$/.test(pinBlock)) throw errors.formatError('PIN block must be 16 hex characters');

    const zpk = acquirerConfig?.['zpkWrapped'] as string | undefined;
    if (!this.deps.hsm || !zpk) return pinBlock.toUpperCase();

    const tpk = await keysRepo.getActive(terminal.id, 'TPK');
    if (!tpk) throw errors.securityViolation('Terminal has no active PIN key — run a key exchange (logon)');

    try {
      return await this.deps.hsm.translatePin({
        pinBlockHex: pinBlock,
        fromWrappedKey: tpk.wrapped_key,
        toWrappedKey: zpk,
        pan,
        toFormat: (acquirerConfig?.['pinBlockFormat'] as '0' | '1' | '3') ?? '0',
      });
    } catch {
      // Never leak why translation failed — it is a PIN oracle otherwise.
      throw errors.securityViolation('PIN block could not be translated');
    }
  }

  private async finalise(
    txn: Transaction,
    responseCode: string,
    startedAt: number,
    extra: { status?: Transaction['status']; acquirerCode?: string; batchNumber?: number | null } = {},
  ): Promise<SwitchResult> {
    const completed = await txnRepo.complete(txn.id, {
      status: extra.status ?? (isApproved(responseCode) ? 'APPROVED' : 'DECLINED'),
      responseCode,
      responseMessage: describe(responseCode),
      acquirerCode: extra.acquirerCode ?? null,
      latencyMs: Date.now() - startedAt,
    });
    txnTotal.inc({
      type: txn.txn_type, channel: txn.channel, response_code: responseCode,
      acquirer: extra.acquirerCode ?? 'none', scheme: txn.card_scheme ?? 'UNKNOWN',
    });
    return toResult(completed, describe(responseCode), { batchNumber: extra.batchNumber ?? null });
  }

  // =========================================================================
  // Void (cancel an approved transaction from the same batch)
  // =========================================================================
  private async processVoid(
    request: SwitchRequest,
    terminal: TerminalWithMerchant,
    startedAt: number,
  ): Promise<SwitchResult> {
    const original = await this.findOriginal(request, terminal);
    const log = childLogger({ terminalId: terminal.terminal_id, originalRrn: original.rrn, txnType: 'VOID' });

    // Serialise against a concurrent void / late response on the same original.
    return withTransaction(async (client) => {
      const locked = await txnRepo.lockForUpdate(original.id, client);
      if (!locked) throw errors.notFound('Original transaction disappeared');
      if (locked.status === 'VOIDED' || locked.status === 'REVERSED') {
        throw errors.invalidTransaction('Original transaction has already been voided');
      }
      if (locked.status !== 'APPROVED') {
        throw errors.invalidTransaction(`Only approved transactions can be voided (original is ${locked.status})`);
      }
      if (request.amountMinor && request.amountMinor !== locked.amount_minor) {
        throw errors.invalidAmount('Void amount must equal the original amount');
      }

      const now = new Date();
      const voidTxn = await txnRepo.insertPending({
        rrn: request.rrn ?? generateRrn(),
        stan: request.stan,
        channel: request.channel,
        mti: request.mti ?? null,
        processingCode: PROCESSING_CODES.VOID,
        txnType: 'VOID',
        terminalPk: terminal.id,
        terminalId: terminal.terminal_id,
        merchantPk: terminal.merchant.id,
        merchantId: terminal.merchant.merchant_id,
        amountMinor: locked.amount_minor,
        cashbackMinor: locked.cashback_minor,
        currency: locked.currency,
        cardToken: locked.card_token,
        panMasked: locked.pan_masked,
        cardScheme: locked.card_scheme,
        entryMode: locked.entry_mode,
        originalTxnId: locked.id,
        batchId: locked.batch_id,
        idempotencyKey: request.idempotencyKey ?? null,
        localDate: request.localDate ?? mmdd(now),
        localTime: request.localTime ?? hhmmss(now),
        businessDate: businessDate(now),
        additional: { originalRrn: locked.rrn, reason: request.reference ?? 'MERCHANT_VOID' },
      }, client);

      let responseCode = APPROVED;
      let acquirerRef: string | null = null;

      if (locked.acquirer_pk) {
        const card = locked.card_token ? await this.deps.vault.detokenize(locked.card_token, client) : null;
        if (!card) {
          log.warn({ txnId: locked.id }, 'void without PAN — sending reference-only reversal');
        }
        const entry = this.deps.registry.get(locked.acquirer_pk);
        if (entry) {
          try {
            const response = await this.deps.registry.dispatch(locked.acquirer_pk, {
              txnId: voidTxn.id,
              rrn: voidTxn.rrn,
              stan: voidTxn.stan,
              txnType: 'VOID',
              processingCode: locked.processing_code ?? PROCESSING_CODES.PURCHASE,
              amountMinor: locked.amount_minor,
              cashbackMinor: locked.cashback_minor,
              currency: locked.currency,
              pan: card?.pan ?? '',
              expiry: card?.expiry,
              entryMode: locked.entry_mode ?? '000',
              posConditionCode: '00',
              terminalId: terminal.terminal_id,
              merchantId: terminal.merchant.merchant_id,
              merchantName: terminal.merchant.name,
              mcc: terminal.merchant.mcc,
              localDate: voidTxn.local_date ?? mmdd(now),
              localTime: voidTxn.local_time ?? hhmmss(now),
              originalRrn: locked.rrn,
              originalStan: locked.stan,
              originalAmountMinor: locked.amount_minor,
              isReversal: true,
              reversalReason: 'VOID',
            }, 'reverse');
            responseCode = response.responseCode;
            acquirerRef = response.acquirerRef ?? null;
          } catch (err) {
            // The acquirer must still learn about the void; queue it and tell
            // the POS the void is accepted (the switch owns delivery from here).
            log.warn({ err }, 'void could not be delivered inline, queued for retry');
            await txnRepo.scheduleReversal(locked.id, 'VOID', 0, client);
            responseCode = APPROVED;
          }
        }
      }

      const approved = isApproved(responseCode);
      if (approved) {
        await client.query(`UPDATE transactions SET status = 'VOIDED' WHERE id = $1`, [locked.id]);
        await txnRepo.addEvent(locked.id, 'voided', { by: voidTxn.id }, client);
      }

      const completed = await txnRepo.complete(voidTxn.id, {
        status: approved ? 'APPROVED' : 'DECLINED',
        responseCode,
        responseMessage: describe(responseCode),
        authCode: locked.auth_code,
        acquirerPk: locked.acquirer_pk,
        acquirerCode: locked.acquirer_code,
        acquirerRef,
        latencyMs: Date.now() - startedAt,
      }, client);

      txnTotal.inc({
        type: 'VOID', channel: request.channel, response_code: responseCode,
        acquirer: locked.acquirer_code ?? 'none', scheme: locked.card_scheme ?? 'UNKNOWN',
      });
      return toResult(completed, describe(responseCode));
    });
  }

  /** A POS-initiated 0400: the terminal never saw our response. */
  private async processReversalRequest(
    request: SwitchRequest,
    terminal: TerminalWithMerchant,
    startedAt: number,
  ): Promise<SwitchResult> {
    const original = await this.findOriginal(request, terminal);

    if (original.status === 'REVERSED' || original.status === 'VOIDED') {
      return toResult(original, 'Already reversed', { responseCode: APPROVED, approved: true });
    }
    if (original.status === 'APPROVED' || original.status === 'TIMEOUT' || original.status === 'PENDING') {
      await txnRepo.scheduleReversal(original.id, request.reference ?? 'POS_REVERSAL');
      await txnRepo.addEvent(original.id, 'reversal.requested', { channel: request.channel });
    }

    const now = new Date();
    const reversal = await txnRepo.insertPending({
      rrn: request.rrn ?? generateRrn(),
      stan: request.stan,
      channel: request.channel,
      mti: request.mti ?? null,
      processingCode: original.processing_code,
      txnType: 'REVERSAL',
      terminalPk: terminal.id,
      terminalId: terminal.terminal_id,
      merchantPk: terminal.merchant.id,
      merchantId: terminal.merchant.merchant_id,
      amountMinor: original.amount_minor,
      currency: original.currency,
      cardToken: original.card_token,
      panMasked: original.pan_masked,
      cardScheme: original.card_scheme,
      originalTxnId: original.id,
      batchId: original.batch_id,
      idempotencyKey: request.idempotencyKey ?? null,
      localDate: request.localDate ?? mmdd(now),
      localTime: request.localTime ?? hhmmss(now),
      businessDate: businessDate(now),
      additional: { originalRrn: original.rrn, reason: request.reference ?? 'POS_REVERSAL' },
    });

    const completed = await txnRepo.complete(reversal.id, {
      status: 'APPROVED',
      responseCode: APPROVED,
      responseMessage: 'Reversal accepted',
      acquirerPk: original.acquirer_pk,
      acquirerCode: original.acquirer_code,
      latencyMs: Date.now() - startedAt,
    });
    txnTotal.inc({
      type: 'REVERSAL', channel: request.channel, response_code: APPROVED,
      acquirer: original.acquirer_code ?? 'none', scheme: original.card_scheme ?? 'UNKNOWN',
    });
    return toResult(completed, 'Reversal accepted');
  }

  private async findOriginal(request: SwitchRequest, terminal: TerminalWithMerchant): Promise<Transaction> {
    const original = request.originalTxnId
      ? await txnRepo.findById(request.originalTxnId)
      : await txnRepo.findOriginal({
          terminalId: terminal.terminal_id,
          rrn: request.originalRrn,
          stan: request.originalStan,
        });
    if (!original) throw errors.notFound('Original transaction not found for this terminal');
    if (original.terminal_id !== terminal.terminal_id) {
      throw errors.notFound('Original transaction belongs to another terminal');
    }
    return original;
  }

  // =========================================================================
  // Settlement / batch close
  // =========================================================================
  private async processSettlement(
    request: SwitchRequest,
    terminal: TerminalWithMerchant,
    startedAt: number,
  ): Promise<SwitchResult> {
    const batch = await batchesRepo.currentOpen(terminal.id, terminal.terminal_id);
    const totals = await txnRepo.batchTotals(batch.id);

    // Tell every acquirer that carried traffic in this batch.
    const acquirerResults: Record<string, string> = {};
    for (const entry of this.deps.registry.list()) {
      if (!entry.connector.settle) continue;
      try {
        const response = await entry.connector.settle({
          terminalId: terminal.terminal_id,
          merchantId: terminal.merchant.merchant_id,
          batchNumber: batch.batch_number,
          currency: request.currency,
          ...totals,
        });
        acquirerResults[entry.acquirer.code] = response.responseCode;
      } catch (err) {
        acquirerResults[entry.acquirer.code] = 'ERR';
        childLogger({ acquirer: entry.acquirer.code }).warn({ err }, 'settlement advice failed');
      }
    }

    const { closed, next } = await batchesRepo.close(terminal.id, terminal.terminal_id, {
      ...totals, acquirers: acquirerResults,
    });

    const now = new Date();
    const settlementTxn = await txnRepo.insertPending({
      rrn: request.rrn ?? generateRrn(),
      stan: request.stan,
      channel: request.channel,
      mti: request.mti ?? null,
      processingCode: PROCESSING_CODES.SETTLEMENT,
      txnType: 'SETTLEMENT',
      terminalPk: terminal.id,
      terminalId: terminal.terminal_id,
      merchantPk: terminal.merchant.id,
      merchantId: terminal.merchant.merchant_id,
      amountMinor: totals.netAmount,
      currency: request.currency,
      batchId: closed.id,
      idempotencyKey: request.idempotencyKey ?? null,
      localDate: request.localDate ?? mmdd(now),
      localTime: request.localTime ?? hhmmss(now),
      businessDate: businessDate(now),
      additional: { ...totals, batchNumber: closed.batch_number, acquirers: acquirerResults },
    });

    const completed = await txnRepo.complete(settlementTxn.id, {
      status: 'APPROVED',
      responseCode: APPROVED,
      responseMessage: 'Batch closed',
      latencyMs: Date.now() - startedAt,
    });

    return toResult(completed, 'Batch closed', {
      batchNumber: closed.batch_number,
      additional: { ...totals, closedBatch: closed.batch_number, newBatch: next.batch_number },
    });
  }

  // =========================================================================
  // Reversal delivery (used by the background worker)
  // =========================================================================
  async deliverReversal(txn: Transaction): Promise<boolean> {
    const log = childLogger({ txnId: txn.id, rrn: txn.rrn, attempt: txn.reversal_attempts });
    if (!txn.acquirer_pk) {
      // Nothing ever reached an acquirer, so there is nothing to reverse.
      await txnRepo.markReversalSent(txn.id);
      return true;
    }
    const card = txn.card_token ? await this.deps.vault.detokenize(txn.card_token) : null;
    const terminal = await terminalsRepo.findByTerminalId(txn.terminal_id);

    try {
      const response = await this.deps.registry.dispatch(txn.acquirer_pk, {
        txnId: txn.id,
        rrn: txn.rrn,
        stan: txn.stan,
        txnType: 'REVERSAL',
        processingCode: txn.processing_code ?? PROCESSING_CODES.PURCHASE,
        amountMinor: txn.amount_minor,
        cashbackMinor: txn.cashback_minor,
        currency: txn.currency,
        pan: card?.pan ?? '',
        expiry: card?.expiry,
        entryMode: txn.entry_mode ?? '000',
        posConditionCode: '00',
        terminalId: txn.terminal_id,
        merchantId: txn.merchant_id,
        merchantName: terminal?.merchant.name ?? '',
        mcc: terminal?.merchant.mcc ?? '5999',
        localDate: txn.local_date ?? mmdd(),
        localTime: txn.local_time ?? hhmmss(),
        originalRrn: txn.rrn,
        originalStan: txn.stan,
        originalAmountMinor: txn.amount_minor,
        isReversal: true,
        reversalReason: txn.reversal_reason ?? 'TIMEOUT',
      }, 'reverse');

      if (isApproved(response.responseCode) || !requiresReversal(response.responseCode)) {
        await txnRepo.markReversalSent(txn.id);
        await txnRepo.addEvent(txn.id, 'reversal.sent', { responseCode: response.responseCode });
        log.info({ responseCode: response.responseCode }, 'reversal delivered');
        return true;
      }
      throw errors.acquirerUnavailable(`Acquirer answered ${response.responseCode} to the reversal`);
    } catch (err) {
      const attempts = txn.reversal_attempts;
      const max = this.deps.config.REVERSAL_MAX_ATTEMPTS;
      if (attempts >= max) {
        await txnRepo.markReversalFailed(txn.id, null);
        await txnRepo.addEvent(txn.id, 'reversal.exhausted', { attempts });
        log.error({ err, attempts }, 'reversal exhausted — manual intervention required');
        return false;
      }
      const backoff = this.deps.config.REVERSAL_RETRY_BASE_MS * 2 ** attempts;
      await txnRepo.markReversalFailed(txn.id, backoff);
      await txnRepo.addEvent(txn.id, 'reversal.retry', { attempts, backoff });
      log.warn({ err, attempts, backoff }, 'reversal delivery failed, will retry');
      return false;
    }
  }
}

export function hashRequest(request: SwitchRequest): string {
  // Fingerprint of the business content — never the PAN or PIN themselves.
  return createHash('sha256')
    .update([
      request.terminalId, request.stan, request.txnType, String(request.amountMinor),
      request.currency, request.pan ? maskPan(request.pan) : '', request.originalRrn ?? '',
    ].join('|'))
    .digest('hex');
}

export { detectScheme };
