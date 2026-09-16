import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import type { SwitchApp } from '../src/app.js';
import { PosClient, PosApiError } from '../examples/pos-client/pos-client.js';
import { bootSwitch, resetDatabase, seedSimulatorAcquirer, seedTerminal, type TestTerminal } from './helpers/env.js';
import { txnRepo } from '../src/store/repositories/transactions.js';
import { db } from '../src/store/db.js';
import { IsoMessage } from '../src/iso8583/message.js';
import { packMessage, unpackMessage } from '../src/iso8583/codec.js';
import { encodeFrame, FrameDecoder } from '../src/net/framing.js';
import { hhmmss, mmdd, mmddhhmmss } from '../src/util/time.js';

const VISA = '4111111111111111';
const TRACK2 = '4111111111111111=3012101000000000';

let app: SwitchApp;
let terminal: TestTerminal;
let pos: PosClient;

beforeAll(async () => {
  app = await bootSwitch();
  await resetDatabase();
  await seedSimulatorAcquirer(1_200);
  terminal = await seedTerminal({ crypto: app.crypto });
  await app.router.load();
  await app.registry.load();

  pos = new PosClient({
    baseUrl: `http://127.0.0.1:${app.httpPort}`,
    terminalId: terminal.terminalId,
    apiKey: terminal.apiKey,
    hmacSecret: terminal.hmacSecret,
  });
}, 60_000);

afterAll(async () => {
  await app?.stop();
});

// ---------------------------------------------------------------------------
describe('REST: happy path', () => {
  it('approves a purchase and returns a receipt-ready result', async () => {
    const result = await pos.purchase({ stan: pos.nextStan(), amountMinor: 12_550, pan: VISA, expiry: '3012' });

    expect(result.approved).toBe(true);
    expect(result.responseCode).toBe('00');
    expect(result.authCode).toMatch(/^[0-9A-Z]{6}$/);
    expect(result.rrn).toHaveLength(12);
    expect(result.amountMinor).toBe(12_550);
    expect(result.cardMasked).toBe('411111******1111');
    expect(result.cardScheme).toBe('VISA');
    expect(result.acquirer).toBe('SIM');
    expect(result.batchNumber).toBe(1);
  });

  it('accepts a swiped card via track 2', async () => {
    const result = await pos.purchase({ stan: pos.nextStan(), amountMinor: 2_000, track2: TRACK2, entryMode: '021' });
    expect(result.approved).toBe(true);
    expect(result.cardMasked).toBe('411111******1111');
  });

  it('never persists or returns the clear PAN', async () => {
    const result = await pos.purchase({ stan: pos.nextStan(), amountMinor: 3_000, pan: VISA, expiry: '3012' });
    const { rows } = await db().query('SELECT * FROM transactions WHERE id = $1', [result.transactionId]);
    expect(JSON.stringify(rows[0])).not.toContain(VISA);

    const vault = await db().query('SELECT pan_enc, pan_masked FROM card_vault');
    expect(vault.rows[0].pan_masked).toBe('411111******1111');
    expect(vault.rows[0].pan_enc).not.toContain(VISA);
  });

  it('reuses one vault token for the same card', async () => {
    await pos.purchase({ stan: pos.nextStan(), amountMinor: 1_100, pan: VISA, expiry: '3012' });
    const { rows } = await db().query('SELECT count(*)::int AS n FROM card_vault WHERE last4 = $1', ['1111']);
    expect(rows[0].n).toBe(1);
  });

  it('looks a transaction up by RRN', async () => {
    const result = await pos.purchase({ stan: pos.nextStan(), amountMinor: 4_000, pan: VISA, expiry: '3012' });
    const fetched = await pos.getTransaction(result.rrn);
    expect(fetched.transactionId).toBe(result.transactionId);
    expect(fetched.amountMinor).toBe(4_000);
  });
});

describe('REST: declines are answers, not errors', () => {
  it('returns 51 insufficient funds with HTTP 200', async () => {
    const result = await pos.purchase({ stan: pos.nextStan(), amountMinor: 15_100, pan: VISA, expiry: '3012' });
    expect(result.approved).toBe(false);
    expect(result.responseCode).toBe('51');
    expect(result.responseMessage).toBe('Insufficient funds');
    expect(result.authCode).toBeNull();
  });

  it('rejects an expired card before it reaches the acquirer', async () => {
    await expect(pos.purchase({ stan: pos.nextStan(), amountMinor: 1_000, pan: VISA, expiry: '2001' }))
      .rejects.toMatchObject({ responseCode: '54' });
  });

  it('rejects a PAN that fails the Luhn check', async () => {
    await expect(pos.purchase({ stan: pos.nextStan(), amountMinor: 1_000, pan: '4111111111111112', expiry: '3012' }))
      .rejects.toMatchObject({ responseCode: '14' });
  });

  it('rejects an amount above the terminal limit', async () => {
    await expect(pos.purchase({ stan: pos.nextStan(), amountMinor: 99_000_000, pan: VISA, expiry: '3012' }))
      .rejects.toMatchObject({ responseCode: '13' });
  });

  it('rejects a request with no card data at all', async () => {
    await expect(pos.call('POST', '/v1/pos/transactions/purchase', { stan: pos.nextStan(), amountMinor: 100 }))
      .rejects.toMatchObject({ code: 'FORMAT_ERROR' });
  });
});

describe('REST: duplicate protection', () => {
  it('refuses a reused STAN on the same business day', async () => {
    const stan = pos.nextStan();
    await pos.purchase({ stan, amountMinor: 1_000, pan: VISA, expiry: '3012' }, `idem-${stan}-a`);
    await expect(pos.purchase({ stan, amountMinor: 1_000, pan: VISA, expiry: '3012' }, `idem-${stan}-b`))
      .rejects.toMatchObject({ responseCode: '94' });
  });

  it('replays the original outcome for a repeated Idempotency-Key', async () => {
    const key = `idem-${Date.now()}`;
    const first = await pos.purchase({ stan: pos.nextStan(), amountMinor: 7_000, pan: VISA, expiry: '3012' }, key);
    const second = await pos.purchase({ stan: pos.nextStan(), amountMinor: 7_000, pan: VISA, expiry: '3012' }, key);

    expect(second.transactionId).toBe(first.transactionId);
    expect(second.rrn).toBe(first.rrn);
    const { rows } = await db().query(
      'SELECT count(*)::int AS n FROM transactions WHERE idempotency_key = $1', [key]);
    expect(rows[0].n).toBe(1);
  });
});

describe('REST: void, refund and reversal', () => {
  it('voids an approved purchase and blocks a second void', async () => {
    const purchase = await pos.purchase({ stan: pos.nextStan(), amountMinor: 8_000, pan: VISA, expiry: '3012' });
    const voided = await pos.void({ stan: pos.nextStan(), originalRrn: purchase.rrn });

    expect(voided.approved).toBe(true);
    const original = await txnRepo.findById(purchase.transactionId);
    expect(original?.status).toBe('VOIDED');

    await expect(pos.void({ stan: pos.nextStan(), originalRrn: purchase.rrn }))
      .rejects.toMatchObject({ responseCode: '12' });
  });

  it('refuses to void a declined transaction', async () => {
    const declined = await pos.purchase({ stan: pos.nextStan(), amountMinor: 15_100, pan: VISA, expiry: '3012' });
    await expect(pos.void({ stan: pos.nextStan(), originalRrn: declined.rrn }))
      .rejects.toMatchObject({ responseCode: '12' });
  });

  it('refuses to void a transaction from another terminal', async () => {
    const purchase = await pos.purchase({ stan: pos.nextStan(), amountMinor: 1_700, pan: VISA, expiry: '3012' });
    const other = await seedTerminal({ terminalId: 'TERM0009', crypto: app.crypto });
    const otherPos = new PosClient({
      baseUrl: `http://127.0.0.1:${app.httpPort}`,
      terminalId: other.terminalId, apiKey: other.apiKey, hmacSecret: other.hmacSecret,
    });
    await expect(otherPos.void({ stan: otherPos.nextStan(), originalRrn: purchase.rrn }))
      .rejects.toMatchObject({ responseCode: '25' });
  });

  it('processes a refund as its own transaction', async () => {
    const refund = await pos.refund({ stan: pos.nextStan(), amountMinor: 2_500, pan: VISA, expiry: '3012' });
    expect(refund.approved).toBe(true);
    expect(refund.type).toBe('REFUND');
  });

  it('accepts a POS-initiated reversal and queues delivery', async () => {
    const purchase = await pos.purchase({ stan: pos.nextStan(), amountMinor: 6_100, pan: VISA, expiry: '3012' });
    const reversal = await pos.reversal({ stan: pos.nextStan(), originalRrn: purchase.rrn });
    expect(reversal.approved).toBe(true);

    const original = await txnRepo.findById(purchase.transactionId);
    expect(['PENDING', 'SENT']).toContain(original?.reversal_state);
  });
});

describe('REST: acquirer timeout drives an automatic reversal', () => {
  it('answers 68 and delivers the reversal in the background', async () => {
    // The simulator swallows amounts ending in 6800 to emulate a black hole.
    const result = await pos.purchase({ stan: pos.nextStan(), amountMinor: 6_800, pan: VISA, expiry: '3012' });

    expect(result.approved).toBe(false);
    expect(result.responseCode).toBe('68');

    const pending = await txnRepo.findById(result.transactionId);
    expect(pending?.status).toBe('TIMEOUT');
    expect(pending?.reversal_state).toBe('PENDING');

    // The worker retries until the acquirer acknowledges.
    for (let i = 0; i < 40; i++) {
      const current = await txnRepo.findById(result.transactionId);
      if (current?.reversal_state === 'SENT') {
        expect(current.status).toBe('REVERSED');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('reversal was never delivered');
  }, 30_000);
});

describe('REST: balance inquiry and batch settlement', () => {
  it('returns the balance from the acquirer', async () => {
    const result = await pos.balanceInquiry({ stan: pos.nextStan(), pan: VISA, expiry: '3012' });
    expect(result.approved).toBe(true);
    expect(result.balanceMinor).toBe(125_000);
  });

  it('closes the batch with totals and opens the next one', async () => {
    const before = await pos.currentBatch();
    expect(before.totals.saleCount).toBeGreaterThan(0);

    const closed = await pos.closeBatch({ stan: pos.nextStan() });
    expect(closed.approved).toBe(true);
    expect(closed.details).toMatchObject({ closedBatch: before.batchNumber, newBatch: before.batchNumber + 1 });

    const after = await pos.currentBatch();
    expect(after.batchNumber).toBe(before.batchNumber + 1);
    expect(after.totals.saleCount).toBe(0);
  });
});

describe('REST: authentication', () => {
  const rawPost = async (headers: Record<string, string>, body: unknown) =>
    fetch(`http://127.0.0.1:${app.httpPort}/v1/pos/transactions/purchase`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  it('rejects an unsigned request', async () => {
    const response = await rawPost(
      { 'x-terminal-id': terminal.terminalId, 'x-api-key': terminal.apiKey },
      { stan: '999001', amountMinor: 100, pan: VISA, expiry: '3012' });
    expect(response.status).toBe(401);
  });

  it('rejects a wrong API key', async () => {
    const bad = new PosClient({
      baseUrl: `http://127.0.0.1:${app.httpPort}`,
      terminalId: terminal.terminalId, apiKey: 'psk_wrong', hmacSecret: terminal.hmacSecret,
    });
    await expect(bad.echo()).rejects.toBeInstanceOf(PosApiError);
  });

  it('rejects a tampered body (signature covers the payload)', async () => {
    const signed = new PosClient({
      baseUrl: `http://127.0.0.1:${app.httpPort}`,
      terminalId: terminal.terminalId, apiKey: terminal.apiKey, hmacSecret: terminal.hmacSecret,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        body.amountMinor = 1; // change the amount after signing
        return fetch(url as string, { ...init, body: JSON.stringify(body) });
      }) as typeof fetch,
    });
    await expect(signed.purchase({ stan: signed.nextStan(), amountMinor: 50_000, pan: VISA, expiry: '3012' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('rejects a replayed request (nonce reuse)', async () => {
    const path = '/v1/pos/echo';
    const body = '{}';
    const { createHash, createHmac, randomUUID } = await import('node:crypto');
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = randomUUID();
    const canonical = ['POST', path, timestamp, nonce, createHash('sha256').update(body).digest('hex')].join('\n');
    const signature = createHmac('sha256', terminal.hmacSecret).update(canonical).digest('hex');
    const headers = {
      'content-type': 'application/json',
      'x-terminal-id': terminal.terminalId,
      'x-api-key': terminal.apiKey,
      'x-timestamp': timestamp,
      'x-nonce': nonce,
      'x-signature': signature,
    };
    const url = `http://127.0.0.1:${app.httpPort}${path}`;
    const first = await fetch(url, { method: 'POST', headers, body });
    const second = await fetch(url, { method: 'POST', headers, body });
    expect(first.status).toBe(200);
    expect(second.status).toBe(401);
  });

  it('rejects a stale timestamp', async () => {
    const { createHash, createHmac, randomUUID } = await import('node:crypto');
    const timestamp = String(Math.floor(Date.now() / 1000) - 10_000);
    const nonce = randomUUID();
    const canonical = ['POST', '/v1/pos/echo', timestamp, nonce, createHash('sha256').update('{}').digest('hex')].join('\n');
    const response = await fetch(`http://127.0.0.1:${app.httpPort}/v1/pos/echo`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-terminal-id': terminal.terminalId,
        'x-api-key': terminal.apiKey,
        'x-timestamp': timestamp,
        'x-nonce': nonce,
        'x-signature': createHmac('sha256', terminal.hmacSecret).update(canonical).digest('hex'),
      },
      body: '{}',
    });
    expect(response.status).toBe(401);
  });

  it('refuses a suspended terminal', async () => {
    const suspended = await seedTerminal({ terminalId: 'TERM0008', crypto: app.crypto });
    await db().query(`UPDATE terminals SET status = 'SUSPENDED' WHERE terminal_id = $1`, ['TERM0008']);
    const client = new PosClient({
      baseUrl: `http://127.0.0.1:${app.httpPort}`,
      terminalId: suspended.terminalId, apiKey: suspended.apiKey, hmacSecret: suspended.hmacSecret,
    });
    await expect(client.echo()).rejects.toMatchObject({ responseCode: '62' });
  });
});

describe('REST: logon and key exchange', () => {
  it('issues session keys under the terminal master key', async () => {
    await fetch(`http://127.0.0.1:${app.httpPort}/v1/admin/terminals/${terminal.terminalId}/keys/tmk`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': 'test-admin-key' },
      body: '{}',
    });

    const logon = await pos.logon() as any;
    expect(logon.terminalId).toBe(terminal.terminalId);
    expect(logon.keys.tpk.cryptogram).toMatch(/^[0-9A-F]{32}$/);
    expect(logon.keys.tpk.kcv).toMatch(/^[0-9A-F]{6}$/);
    expect(logon.keys.tak.cryptogram).toMatch(/^[0-9A-F]{32}$/);
    expect(logon.keys.tpk.cryptogram).not.toBe(logon.keys.tak.cryptogram);
  });
});

describe('health endpoints', () => {
  it('reports liveness and readiness', async () => {
    const health = await fetch(`http://127.0.0.1:${app.httpPort}/healthz`).then((r) => r.json());
    expect(health.status).toBe('ok');

    const ready = await fetch(`http://127.0.0.1:${app.httpPort}/readyz`);
    expect(ready.status).toBe(200);
    expect((await ready.json()).checks).toMatchObject({ database: true, redis: true, routingTable: true });
  });

  it('exposes Prometheus metrics', async () => {
    const metrics = await fetch(`http://127.0.0.1:${app.httpPort}/metrics`).then((r) => r.text());
    expect(metrics).toContain('psw_transactions_total');
    expect(metrics).toContain('psw_transaction_duration_seconds');
  });
});

// ---------------------------------------------------------------------------
describe('ISO 8583 front-end', () => {
  class IsoTestClient {
    private socket!: net.Socket;
    private decoder = new FrameDecoder({ header: 'bin2', maxMessageBytes: 65_536, lengthIncludesHeader: false });
    private waiters: Array<(msg: IsoMessage) => void> = [];
    private stan = 500_000;

    async connect(port: number): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        this.socket = net.createConnection({ host: '127.0.0.1', port }, resolve);
        this.socket.once('error', reject);
      });
      this.socket.on('data', (chunk) => {
        for (const frame of this.decoder.push(chunk)) {
          this.waiters.shift()?.(unpackMessage(frame));
        }
      });
    }

    nextStan(): string {
      this.stan = (this.stan + 1) % 1_000_000;
      return String(this.stan).padStart(6, '0');
    }

    send(message: IsoMessage, timeoutMs = 10_000): Promise<IsoMessage> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('iso response timeout')), timeoutMs);
        this.waiters.push((msg) => { clearTimeout(timer); resolve(msg); });
        this.socket.write(encodeFrame(packMessage(message), {
          header: 'bin2', maxMessageBytes: 65_536, lengthIncludesHeader: false,
        }));
      });
    }

    close(): void { this.socket.destroy(); }
  }

  let iso: IsoTestClient;

  beforeAll(async () => {
    iso = new IsoTestClient();
    await iso.connect(app.isoPort!);
  });

  afterAll(() => iso?.close());

  it('answers an echo test (0800/0810)', async () => {
    const response = await iso.send(new IsoMessage('0800')
      .set(7, mmddhhmmss()).set(11, iso.nextStan()).set(41, terminal.terminalId).set(70, '301'));
    expect(response.mti).toBe('0810');
    expect(response.get(39)).toBe('00');
  });

  it('performs key exchange (0800 with DE 70 = 101)', async () => {
    const response = await iso.send(new IsoMessage('0800')
      .set(7, mmddhhmmss()).set(11, iso.nextStan()).set(41, terminal.terminalId).set(70, '101'));
    expect(response.get(39)).toBe('00');
    const de48 = response.get(48)!;
    expect(de48).toContain('TP032');
    expect(de48).toContain('TK032');
  });

  it('approves a purchase (0200/0210) and echoes RRN and auth code', async () => {
    const stan = iso.nextStan();
    const response = await iso.send(new IsoMessage('0200')
      .set(2, VISA).set(3, '000000').set(4, '000000009900').set(7, mmddhhmmss())
      .set(11, stan).set(12, hhmmss()).set(13, mmdd()).set(14, '3012').set(22, '051')
      .set(25, '00').set(41, terminal.terminalId).set(42, terminal.merchantId).set(49, '818'));

    expect(response.mti).toBe('0210');
    expect(response.get(39)).toBe('00');
    expect(response.get(11)).toBe(stan);
    expect(response.get(37)).toHaveLength(12);
    expect(response.get(38)).toMatch(/^[0-9A-Z]{6}$/);
    // Card data must never come back to the terminal.
    expect(response.get(2)).toBeUndefined();
    expect(response.get(52)).toBeUndefined();
  });

  it('declines with the acquirer response code', async () => {
    const response = await iso.send(new IsoMessage('0200')
      .set(2, VISA).set(3, '000000').set(4, '000000015100').set(7, mmddhhmmss())
      .set(11, iso.nextStan()).set(12, hhmmss()).set(13, mmdd()).set(14, '3012')
      .set(22, '051').set(25, '00').set(41, terminal.terminalId).set(49, '818'));
    expect(response.get(39)).toBe('51');
    expect(response.get(38)).toBeUndefined();
  });

  it('rejects a reused STAN with 94', async () => {
    const stan = iso.nextStan();
    const build = () => new IsoMessage('0200')
      .set(2, VISA).set(3, '000000').set(4, '000000001000').set(7, mmddhhmmss())
      .set(11, stan).set(12, hhmmss()).set(13, mmdd()).set(14, '3012')
      .set(22, '051').set(25, '00').set(41, terminal.terminalId).set(49, '818');
    expect((await iso.send(build())).get(39)).toBe('00');
    expect((await iso.send(build())).get(39)).toBe('94');
  });

  it('rejects an unknown terminal', async () => {
    const response = await iso.send(new IsoMessage('0200')
      .set(2, VISA).set(3, '000000').set(4, '000000001000').set(7, mmddhhmmss())
      .set(11, iso.nextStan()).set(12, hhmmss()).set(13, mmdd())
      .set(22, '051').set(41, 'NOSUCH01').set(49, '818'));
    expect(response.get(39)).toBe('63');
  });

  it('handles a reversal (0400/0410)', async () => {
    const stan = iso.nextStan();
    const purchase = await iso.send(new IsoMessage('0200')
      .set(2, VISA).set(3, '000000').set(4, '000000002200').set(7, mmddhhmmss())
      .set(11, stan).set(12, hhmmss()).set(13, mmdd()).set(14, '3012')
      .set(22, '051').set(25, '00').set(41, terminal.terminalId).set(49, '818'));
    expect(purchase.get(39)).toBe('00');

    const reversal = await iso.send(new IsoMessage('0400')
      .set(2, VISA).set(3, '000000').set(4, '000000002200').set(7, mmddhhmmss())
      .set(11, iso.nextStan()).set(12, hhmmss()).set(13, mmdd())
      .set(41, terminal.terminalId).set(49, '818')
      .set(62, purchase.get(37)!)
      .set(90, `0200${stan}${mmddhhmmss()}${'0'.repeat(22)}`));
    expect(reversal.mti).toBe('0410');
    expect(reversal.get(39)).toBe('00');
  });

  it('answers a malformed processing code with 12 instead of dropping the link', async () => {
    const response = await iso.send(new IsoMessage('0200')
      .set(2, VISA).set(3, '770000').set(4, '000000001000').set(7, mmddhhmmss())
      .set(11, iso.nextStan()).set(12, hhmmss()).set(13, mmdd())
      .set(22, '051').set(41, terminal.terminalId).set(49, '818'));
    expect(response.get(39)).toBe('12');
  });
});
