import type { Config } from './config/index.js';
import { logger } from './observability/logger.js';
import { closePool, createPool, db } from './store/db.js';
import { createKeyValueStore, type KeyValueStore } from './store/redis.js';
import { CryptoService } from './security/crypto.js';
import { SoftwareHsm } from './security/hsm.js';
import { AcquirerRegistry } from './connectors/registry.js';
import { Router } from './core/router.js';
import { Processor } from './core/processor.js';
import { KeyService } from './core/key-service.js';
import { ReversalWorker } from './core/reversal-worker.js';
import { makeVaultRepo, type VaultRepo } from './store/repositories/vault.js';
import { IsoHandler } from './net/iso-handler.js';
import { IsoServer } from './net/iso-server.js';
import { buildHttpServer } from './api/server.js';
import { runMigrations } from './store/migrate.js';

export interface SwitchApp {
  config: Config;
  processor: Processor;
  keyService: KeyService;
  router: Router;
  registry: AcquirerRegistry;
  crypto: CryptoService;
  vault: VaultRepo;
  kv: KeyValueStore;
  reversalWorker: ReversalWorker;
  isoServer: IsoServer | null;
  httpServer: Awaited<ReturnType<typeof buildHttpServer>> | null;
  httpPort: number | null;
  isoPort: number | null;
  stop(): Promise<void>;
}

/**
 * Assembles the whole switch and starts listening. Exported separately from the
 * process entry point so tests can boot a real instance on ephemeral ports.
 */
export async function createSwitch(config: Config, opts: { migrate?: boolean } = {}): Promise<SwitchApp> {
  const log = logger();

  createPool(config);
  await db().query('SELECT 1');
  if (opts.migrate !== false) await runMigrations();

  const kv = createKeyValueStore(config.REDIS_URL, config.REDIS_KEY_PREFIX);
  const crypto = new CryptoService(config.masterKey, config.MASTER_KEY_ID);
  const hsm = config.lmk ? new SoftwareHsm(config.lmk) : null;
  if (!hsm) log.warn('no LMK configured — PIN translation and key exchange are disabled');

  const vault = makeVaultRepo(crypto, config.STORE_PAN);
  const registry = new AcquirerRegistry();
  await registry.load();

  const router = new Router();
  await router.load();
  router.startAutoRefresh();

  const processor = new Processor({ config, registry, router, vault, hsm, kv });
  const keyService = new KeyService(hsm);

  const reversalWorker = new ReversalWorker(processor, { intervalMs: config.REVERSAL_WORKER_INTERVAL_MS });
  reversalWorker.start();

  let ready = false;

  const isoServer = config.ISO_ENABLED
    ? new IsoServer(config, new IsoHandler({ config, processor, keyService }))
    : null;
  if (isoServer) await isoServer.start();

  const httpServer = config.HTTP_ENABLED
    ? await buildHttpServer({ config, processor, keyService, router, registry, crypto, kv, isReady: () => ready })
    : null;
  if (httpServer) {
    await httpServer.listen({ host: config.HTTP_HOST, port: config.HTTP_PORT });
    log.info({ port: config.HTTP_PORT }, 'HTTP API started');
  }

  ready = true;

  const httpAddress = httpServer?.server.address();
  const isoAddress = isoServer?.address();

  return {
    config, processor, keyService, router, registry, crypto, vault, kv,
    reversalWorker, isoServer, httpServer,
    httpPort: typeof httpAddress === 'object' && httpAddress ? httpAddress.port : null,
    isoPort: typeof isoAddress === 'object' && isoAddress ? isoAddress.port : null,
    async stop() {
      ready = false;
      if (httpServer) await httpServer.close();
      if (isoServer) await isoServer.stop(config.SHUTDOWN_GRACE_MS);
      await reversalWorker.stop();
      router.stop();
      await registry.stopAll();
      await kv.close();
      await closePool();
    },
  };
}
