import { loadConfig } from '../src/config/index.js';
import { initLogger, logger } from '../src/observability/logger.js';
import { closePool, createPool } from '../src/store/db.js';
import { runMigrations } from '../src/store/migrate.js';

const config = loadConfig();
initLogger({ level: config.LOG_LEVEL, switchId: config.SWITCH_ID, pretty: true });
createPool(config);

try {
  const applied = await runMigrations();
  logger().info({ applied }, 'migrations complete');
} catch (err) {
  logger().error({ err }, 'migration failed');
  process.exitCode = 1;
} finally {
  await closePool();
}
