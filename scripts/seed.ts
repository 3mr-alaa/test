/**
 * Development seed: one merchant, one terminal (with printed credentials), a
 * simulator acquirer and BIN routes for the major schemes. Idempotent.
 *
 *   npm run seed:dev
 */
import { loadConfig } from '../src/config/index.js';
import { initLogger } from '../src/observability/logger.js';
import { closePool, createPool, db } from '../src/store/db.js';
import { runMigrations } from '../src/store/migrate.js';
import { CryptoService } from '../src/security/crypto.js';
import { SoftwareHsm } from '../src/security/hsm.js';
import { KeyService } from '../src/core/key-service.js';
import { acquirersRepo, routesRepo } from '../src/store/repositories/acquirers.js';
import { merchantsRepo, terminalsRepo } from '../src/store/repositories/terminals.js';
import { generateApiKey, generateSecret } from '../src/util/id.js';

const config = loadConfig();
initLogger({ level: 'info', switchId: config.SWITCH_ID, pretty: true });
createPool(config);
await runMigrations();

const crypto = new CryptoService(config.masterKey, config.MASTER_KEY_ID);

const MERCHANT_ID = 'MERCH0000000001';
const TERMINAL_ID = 'TERM0001';

const merchant = (await merchantsRepo.findByMerchantId(MERCHANT_ID))
  ?? (await merchantsRepo.create({
    merchantId: MERCHANT_ID,
    name: 'Demo Store',
    mcc: '5411',
    city: 'Cairo',
    currency: '818',
    countryCode: '818',
  }));

const apiKey = generateApiKey();
const hmacSecret = generateSecret(32);

let terminal = await terminalsRepo.findByTerminalId(TERMINAL_ID);
if (!terminal) {
  terminal = await terminalsRepo.create({
    terminalId: TERMINAL_ID,
    merchantPk: merchant.id,
    serialNumber: 'SN-DEMO-0001',
    apiKeyIndex: crypto.blindIndex(apiKey, 'api-key'),
    hmacSecretEnc: crypto.encrypt(hmacSecret, 'terminal-hmac'),
    maxAmountMinor: 50_000_00,
  });
  console.log('\n=== Terminal credentials (shown once) ===');
  console.log(`  terminalId : ${TERMINAL_ID}`);
  console.log(`  apiKey     : ${apiKey}`);
  console.log(`  hmacSecret : ${hmacSecret}`);
  console.log('=========================================\n');
} else {
  // Re-issue credentials so a repeated seed still yields a usable terminal.
  await db().query('UPDATE terminals SET api_key_index = $2, hmac_secret_enc = $3 WHERE terminal_id = $1',
    [TERMINAL_ID, crypto.blindIndex(apiKey, 'api-key'), crypto.encrypt(hmacSecret, 'terminal-hmac')]);
  console.log('\n=== Terminal credentials re-issued ===');
  console.log(`  terminalId : ${TERMINAL_ID}`);
  console.log(`  apiKey     : ${apiKey}`);
  console.log(`  hmacSecret : ${hmacSecret}`);
  console.log('======================================\n');
}

if (config.lmk) {
  const keyService = new KeyService(new SoftwareHsm(config.lmk));
  const fresh = await terminalsRepo.findByTerminalId(TERMINAL_ID);
  if (fresh) {
    const { kcv } = await keyService.installTmk(fresh, 'seed');
    console.log(`  TMK installed, KCV ${kcv}\n`);
  }
}

const simulator = await acquirersRepo.upsert({
  code: 'SIM',
  name: 'Simulator Acquirer',
  connector: 'simulator',
  config: { latencyMs: 30 },
  timeoutMs: 5_000,
});

const existingRoutes = await routesRepo.listEnabled();
if (existingRoutes.length === 0) {
  const ranges: Array<{ low: string; high: string; scheme?: string }> = [
    { low: '4', high: '4', scheme: 'VISA' },
    { low: '51', high: '55', scheme: 'MASTERCARD' },
    { low: '22', high: '27', scheme: 'MASTERCARD' },
    { low: '34', high: '37', scheme: 'AMEX' },
    { low: '50', high: '50', scheme: 'MEEZA' },
    { low: '0', high: '9' }, // catch-all, lowest priority
  ];
  for (const [index, range] of ranges.entries()) {
    await routesRepo.create({
      binLow: range.low,
      binHigh: range.high,
      acquirerPk: simulator.id,
      scheme: range.scheme ?? null,
      priority: range.scheme ? 10 + index : 900,
    });
  }
  console.log(`  ${ranges.length} BIN routes created -> SIM\n`);
}

await closePool();
console.log('Seed complete.');
