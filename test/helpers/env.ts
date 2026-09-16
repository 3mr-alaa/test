import { randomBytes } from 'node:crypto';
import { loadConfig, type Config } from '../../src/config/index.js';
import { initLogger } from '../../src/observability/logger.js';
import { createSwitch, type SwitchApp } from '../../src/app.js';
import { db } from '../../src/store/db.js';
import { acquirersRepo, routesRepo } from '../../src/store/repositories/acquirers.js';
import { merchantsRepo, terminalsRepo } from '../../src/store/repositories/terminals.js';
import { generateApiKey, generateSecret } from '../../src/util/id.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/switch';
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'error',
    SWITCH_ID: 'TESTSW',
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    REDIS_KEY_PREFIX: `test${Date.now()}:`,
    MASTER_KEY: randomBytes(32).toString('base64'),
    LMK: randomBytes(16).toString('hex'),
    HTTP_PORT: '0',
    ISO_PORT: '0',
    ACQUIRER_TIMEOUT_MS: '2000',
    REVERSAL_WORKER_INTERVAL_MS: '500',
    REVERSAL_RETRY_BASE_MS: '200',
    RATE_LIMIT_ENABLED: 'false',
    ADMIN_API_KEY: 'test-admin-key',
    ...overrides,
  } as NodeJS.ProcessEnv);
}

export interface TestTerminal {
  terminalId: string;
  merchantId: string;
  apiKey: string;
  hmacSecret: string;
}

/** Wipe every table so each suite starts from a known state. */
export async function resetDatabase(): Promise<void> {
  await db().query(`
    TRUNCATE transaction_events, transactions, batches, terminal_keys, terminals,
             merchants, bin_routes, acquirers, card_vault, audit_log, settlements
    RESTART IDENTITY CASCADE`);
}

export async function seedTerminal(opts: {
  terminalId?: string;
  merchantId?: string;
  requirePin?: boolean;
  requireMac?: boolean;
  maxAmountMinor?: number;
  crypto: { blindIndex(v: string, d: string): string; encrypt(v: string, aad?: string): string };
}): Promise<TestTerminal> {
  const terminalId = opts.terminalId ?? 'TERM0001';
  const merchantId = opts.merchantId ?? 'MERCH0000000001';

  const merchant = (await merchantsRepo.findByMerchantId(merchantId))
    ?? (await merchantsRepo.create({ merchantId, name: 'Test Store', mcc: '5411', city: 'Cairo' }));

  const apiKey = generateApiKey();
  const hmacSecret = generateSecret(32);
  await terminalsRepo.create({
    terminalId,
    merchantPk: merchant.id,
    apiKeyIndex: opts.crypto.blindIndex(apiKey, 'api-key'),
    hmacSecretEnc: opts.crypto.encrypt(hmacSecret, 'terminal-hmac'),
    requirePin: opts.requirePin ?? false,
    requireMac: opts.requireMac ?? false,
    maxAmountMinor: opts.maxAmountMinor ?? 1_000_000,
  });

  return { terminalId, merchantId, apiKey, hmacSecret };
}

export async function seedSimulatorAcquirer(timeoutMs = 1_500): Promise<void> {
  const acquirer = await acquirersRepo.upsert({
    code: 'SIM', name: 'Simulator', connector: 'simulator', config: { latencyMs: 5 }, timeoutMs,
  });
  await routesRepo.create({ binLow: '4', binHigh: '4', acquirerPk: acquirer.id, scheme: 'VISA', priority: 10 });
  await routesRepo.create({ binLow: '51', binHigh: '55', acquirerPk: acquirer.id, scheme: 'MASTERCARD', priority: 10 });
  await routesRepo.create({ binLow: '0', binHigh: '9', acquirerPk: acquirer.id, priority: 900 });
}

export async function bootSwitch(overrides: Record<string, string> = {}): Promise<SwitchApp> {
  initLogger({ level: process.env.TEST_LOG_LEVEL ?? 'error', switchId: 'TESTSW' });
  return createSwitch(testConfig(overrides));
}
