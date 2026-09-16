import { z } from 'zod';

/**
 * All configuration comes from the environment (12-factor). The process refuses
 * to boot when a production-critical value is missing or obviously unsafe.
 */
const bool = (def: boolean) =>
  z.string().optional().transform((v) => (v === undefined ? def : /^(1|true|yes|on)$/i.test(v)));

const int = (def: number) =>
  z.string().optional().transform((v) => (v === undefined ? def : Number(v)))
    .pipe(z.number().int().finite());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SWITCH_ID: z.string().default('SWITCH01'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  // ---- HTTP (POS REST API + admin + health/metrics) ----
  HTTP_HOST: z.string().default('0.0.0.0'),
  HTTP_PORT: int(8080),
  HTTP_BODY_LIMIT: int(256 * 1024),
  HTTP_ENABLED: bool(true),
  TRUST_PROXY: bool(false),
  CORS_ORIGINS: z.string().default(''),

  // ---- ISO 8583 TCP front-end (classic POS terminals) ----
  ISO_ENABLED: bool(true),
  ISO_HOST: z.string().default('0.0.0.0'),
  ISO_PORT: int(8583),
  ISO_TLS_ENABLED: bool(false),
  ISO_TLS_KEY_FILE: z.string().optional(),
  ISO_TLS_CERT_FILE: z.string().optional(),
  ISO_TLS_CA_FILE: z.string().optional(),
  ISO_TLS_REQUIRE_CLIENT_CERT: bool(false),
  /** `bin2` = 2-byte big-endian length prefix, `ascii4` = 4 ASCII digits. */
  ISO_LENGTH_HEADER: z.enum(['bin2', 'ascii4']).default('bin2'),
  ISO_LENGTH_INCLUDES_HEADER: bool(false),
  ISO_MAX_MESSAGE_BYTES: int(64 * 1024),
  ISO_IDLE_TIMEOUT_MS: int(180_000),
  ISO_MAX_CONNECTIONS: int(2000),
  ISO_REQUIRE_MAC: bool(false),

  // ---- Persistence ----
  DATABASE_URL: z.string(),
  DB_POOL_MAX: int(20),
  DB_POOL_MIN: int(2),
  DB_STATEMENT_TIMEOUT_MS: int(10_000),
  DB_SSL: bool(false),
  DB_SSL_REJECT_UNAUTHORIZED: bool(true),

  REDIS_URL: z.string().optional(),
  REDIS_KEY_PREFIX: z.string().default('psw:'),

  // ---- Security ----
  /** 32-byte master key, base64 or hex. Encrypts the card vault and stored keys. */
  MASTER_KEY: z.string(),
  MASTER_KEY_ID: z.string().default('mk-1'),
  /** Local Master Key for PIN block translation (3DES, 32 or 48 hex chars). */
  LMK: z.string().optional(),
  HMAC_MAX_SKEW_SECONDS: int(300),
  REQUIRE_REQUEST_SIGNATURE: bool(true),
  ADMIN_API_KEY: z.string().optional(),
  STORE_PAN: bool(true),
  PAN_RETENTION_DAYS: int(400),

  // ---- Processing ----
  DEFAULT_CURRENCY: z.string().length(3).default('818'),
  ACQUIRER_TIMEOUT_MS: int(25_000),
  AUTO_REVERSAL_ENABLED: bool(true),
  REVERSAL_MAX_ATTEMPTS: int(5),
  REVERSAL_RETRY_BASE_MS: int(5_000),
  REVERSAL_WORKER_INTERVAL_MS: int(10_000),
  DUPLICATE_WINDOW_SECONDS: int(86_400),
  IDEMPOTENCY_TTL_SECONDS: int(86_400),
  MAX_TXN_AMOUNT_MINOR: int(100_000_000),
  ECHO_INTERVAL_MS: int(30_000),
  STANDIN_ENABLED: bool(false),
  STANDIN_MAX_AMOUNT_MINOR: int(5_000),

  // ---- Rate limiting ----
  RATE_LIMIT_ENABLED: bool(true),
  RATE_LIMIT_MAX: int(300),
  RATE_LIMIT_WINDOW_MS: int(60_000),

  METRICS_ENABLED: bool(true),
  SHUTDOWN_GRACE_MS: int(20_000),
});

export type Config = z.infer<typeof schema> & {
  isProduction: boolean;
  corsOrigins: string[];
  masterKey: Buffer;
  lmk?: Buffer;
};

function decodeKey(raw: string, name: string, expectedBytes: number[]): Buffer {
  const trimmed = raw.trim();
  const buf = /^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0
    ? Buffer.from(trimmed, 'hex')
    : Buffer.from(trimmed, 'base64');
  if (!expectedBytes.includes(buf.length)) {
    throw new Error(
      `${name} must decode to ${expectedBytes.join(' or ')} bytes (got ${buf.length}). ` +
        'Generate one with: openssl rand -base64 32',
    );
  }
  return buf;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const cfg = parsed.data;
  const isProduction = cfg.NODE_ENV === 'production';
  const masterKey = decodeKey(cfg.MASTER_KEY, 'MASTER_KEY', [32]);
  const lmk = cfg.LMK ? decodeKey(cfg.LMK, 'LMK', [16, 24]) : undefined;

  if (isProduction) {
    const problems: string[] = [];
    if (!cfg.ISO_TLS_ENABLED && cfg.ISO_ENABLED) {
      problems.push('ISO_TLS_ENABLED must be true in production (terminal traffic carries PAN/PIN data)');
    }
    if (!cfg.REQUIRE_REQUEST_SIGNATURE) {
      problems.push('REQUIRE_REQUEST_SIGNATURE must stay enabled in production');
    }
    if (!cfg.REDIS_URL) {
      problems.push('REDIS_URL is required in production for cross-instance idempotency and locking');
    }
    if (!lmk) problems.push('LMK is required in production for PIN block translation');
    if (problems.length) {
      throw new Error(`Refusing to start in production:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    }
  }

  return {
    ...cfg,
    isProduction,
    corsOrigins: cfg.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
    masterKey,
    lmk,
  };
}

let cached: Config | undefined;
export function config(): Config {
  if (!cached) cached = loadConfig();
  return cached;
}
export function setConfigForTests(cfg: Config): void {
  cached = cfg;
}
