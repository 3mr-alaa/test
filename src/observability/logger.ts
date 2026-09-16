import { pino, type Logger } from 'pino';

/**
 * Structured logging with hard redaction of anything that is card data.
 * PCI DSS 3.2/3.4: PAN is only ever logged masked, PIN blocks / track data /
 * CVV / cryptographic keys are never logged at all.
 */
const REDACTED_PATHS = [
  'pan', '*.pan', '*.*.pan',
  'track2', '*.track2', '*.*.track2',
  'track1', '*.track1',
  'pinBlock', '*.pinBlock', '*.*.pinBlock',
  'cvv', '*.cvv', 'cvv2', '*.cvv2',
  'expiry', '*.expiry',
  'key', '*.key', 'keyValue', '*.keyValue',
  'hmacSecret', '*.hmacSecret', 'apiKey', '*.apiKey',
  'authorization', 'req.headers.authorization', 'req.headers["x-api-key"]',
  'req.headers["x-signature"]',
  'de.2', 'de.35', 'de.45', 'de.52', 'de.55',
  'fields.2', 'fields.35', 'fields.45', 'fields.52', 'fields.55',
];

let root: Logger | undefined;

export function initLogger(opts: { level: string; pretty?: boolean; switchId: string }): Logger {
  root = pino({
    level: opts.level,
    base: { switchId: opts.switchId, service: 'payment-switch' },
    redact: { paths: REDACTED_PATHS, censor: '[REDACTED]' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    ...(opts.pretty
      ? { transport: { target: 'pino/file', options: { destination: 1 } } }
      : {}),
  });
  return root;
}

export function logger(): Logger {
  if (!root) root = pino({ level: process.env.LOG_LEVEL ?? 'info', redact: { paths: REDACTED_PATHS, censor: '[REDACTED]' } });
  return root;
}

export function childLogger(bindings: Record<string, unknown>): Logger {
  return logger().child(bindings);
}
