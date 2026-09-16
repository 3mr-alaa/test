import { loadConfig } from './config/index.js';
import { initLogger, logger } from './observability/logger.js';
import { createSwitch } from './app.js';

/**
 * Process entry point. Boots every subsystem in dependency order, then shuts
 * them down in reverse so in-flight transactions can finish and queued
 * reversals are never dropped.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  initLogger({ level: config.LOG_LEVEL, switchId: config.SWITCH_ID, pretty: !config.isProduction });
  const log = logger();
  log.info({ env: config.NODE_ENV, switchId: config.SWITCH_ID }, 'payment switch starting');

  const app = await createSwitch(config);
  log.info({ http: app.httpPort, iso: app.isoPort }, 'payment switch ready');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down');

    const deadline = setTimeout(() => {
      log.error('graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, config.SHUTDOWN_GRACE_MS + 5_000);
    deadline.unref();

    try {
      await app.stop();
      log.info('shutdown complete');
      process.exit(0);
    } catch (err) {
      log.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => log.error({ err: reason }, 'unhandled rejection'));
  process.on('uncaughtException', (err) => {
    log.fatal({ err }, 'uncaught exception — exiting');
    void shutdown('uncaughtException');
  });
}

main().catch((err) => {
  console.error('fatal startup error:', err);
  process.exit(1);
});
