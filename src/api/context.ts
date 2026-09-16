import type { Config } from '../config/index.js';
import type { Processor } from '../core/processor.js';
import type { KeyService } from '../core/key-service.js';
import type { Router } from '../core/router.js';
import type { AcquirerRegistry } from '../connectors/registry.js';
import type { CryptoService } from '../security/crypto.js';
import type { KeyValueStore } from '../store/redis.js';

/** Everything the HTTP layer is allowed to reach. */
export interface ApiContext {
  config: Config;
  processor: Processor;
  keyService: KeyService;
  router: Router;
  registry: AcquirerRegistry;
  crypto: CryptoService;
  kv: KeyValueStore;
  isReady: () => boolean;
}

declare module 'fastify' {
  interface FastifyInstance {
    ctx: ApiContext;
  }
  interface FastifyRequest {
    terminal?: import('../store/types.js').TerminalWithMerchant;
  }
}
