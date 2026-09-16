import { Redis, type RedisOptions } from 'ioredis';
import { logger } from '../observability/logger.js';

/**
 * Small abstraction over Redis for idempotency locks and replay protection.
 * When REDIS_URL is unset the switch falls back to an in-process map, which is
 * correct for a single instance and rejected outright in production config.
 */
export interface KeyValueStore {
  /** Set only when absent. Returns true when this caller won the race. */
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  incr(key: string, ttlSeconds: number): Promise<number>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

class RedisStore implements KeyValueStore {
  constructor(private readonly client: Redis, private readonly prefix: string) {}
  private k(key: string) { return this.prefix + key; }

  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const result = await this.client.set(this.k(key), value, 'EX', ttlSeconds, 'NX');
    return result === 'OK';
  }
  async get(key: string): Promise<string | null> { return this.client.get(this.k(key)); }
  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.client.set(this.k(key), value, 'EX', ttlSeconds);
  }
  async del(key: string): Promise<void> { await this.client.del(this.k(key)); }
  async incr(key: string, ttlSeconds: number): Promise<number> {
    const pipeline = this.client.multi().incr(this.k(key)).expire(this.k(key), ttlSeconds);
    const results = await pipeline.exec();
    return Number(results?.[0]?.[1] ?? 0);
  }
  async ping(): Promise<boolean> {
    try { return (await this.client.ping()) === 'PONG'; } catch { return false; }
  }
  async close(): Promise<void> { await this.client.quit(); }
}

class MemoryStore implements KeyValueStore {
  private readonly map = new Map<string, { value: string; expiresAt: number }>();

  private sweep() {
    const now = Date.now();
    for (const [key, entry] of this.map) if (entry.expiresAt <= now) this.map.delete(key);
  }
  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    this.sweep();
    if (this.map.has(key)) return false;
    this.map.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    return true;
  }
  async get(key: string): Promise<string | null> {
    this.sweep();
    return this.map.get(key)?.value ?? null;
  }
  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.map.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }
  async del(key: string): Promise<void> { this.map.delete(key); }
  async incr(key: string, ttlSeconds: number): Promise<number> {
    this.sweep();
    const current = Number(this.map.get(key)?.value ?? 0) + 1;
    this.map.set(key, { value: String(current), expiresAt: Date.now() + ttlSeconds * 1000 });
    return current;
  }
  async ping(): Promise<boolean> { return true; }
  async close(): Promise<void> { this.map.clear(); }
}

export function createKeyValueStore(url: string | undefined, prefix: string): KeyValueStore {
  if (!url) {
    logger().warn('REDIS_URL not set — using in-process store (single instance only)');
    return new MemoryStore();
  }
  const options: RedisOptions = {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
    retryStrategy: (times: number) => Math.min(times * 200, 3_000),
  };
  const client = new Redis(url, options);
  client.on('error', (err: Error) => logger().error({ err }, 'redis error'));
  return new RedisStore(client, prefix);
}
