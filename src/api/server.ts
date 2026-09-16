import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type { ApiContext } from './context.js';
import { posRoutes } from './routes/pos.js';
import { adminRoutes } from './routes/admin.js';
import { healthRoutes } from './routes/health.js';
import { logger } from '../observability/logger.js';
import { errorsTotal } from '../observability/metrics.js';
import { toSwitchError } from '../util/errors.js';

export async function buildHttpServer(ctx: ApiContext) {
  const app = Fastify({
    loggerInstance: logger(),
    trustProxy: ctx.config.TRUST_PROXY,
    bodyLimit: ctx.config.HTTP_BODY_LIMIT,
    genReqId: () => `req_${Math.random().toString(36).slice(2, 12)}`,
  });

  app.decorate('ctx', ctx);

  // The raw body is needed verbatim for HMAC verification — re-serialising the
  // parsed object would change byte order and break every signature.
  app.addContentTypeParser('application/json', { parseAs: 'string' },
    (request, body: string, done) => {
      (request as { rawBody?: string }).rawBody = body;
      if (body === '' || body === undefined) return done(null, {});
      try {
        done(null, JSON.parse(body));
      } catch (err) {
        done(toSwitchError(err), undefined);
      }
    });

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, {
    origin: ctx.config.corsOrigins.length ? ctx.config.corsOrigins : false,
    credentials: false,
  });

  if (ctx.config.RATE_LIMIT_ENABLED) {
    await app.register(rateLimit, {
      max: ctx.config.RATE_LIMIT_MAX,
      timeWindow: ctx.config.RATE_LIMIT_WINDOW_MS,
      // Limit per terminal where we know it, per IP otherwise.
      keyGenerator: (request) => {
        const header = request.headers['x-terminal-id'];
        const terminalId = Array.isArray(header) ? header[0] : header;
        return terminalId ?? request.ip;
      },
      allowList: (request) => request.url.startsWith('/healthz') || request.url.startsWith('/metrics'),
    });
  }

  app.setErrorHandler((error, request, reply) => {
    const err = toSwitchError(error);
    errorsTotal.inc({ code: err.code, channel: 'REST' });
    request.log.warn({ err, code: err.code, url: request.url }, 'request failed');
    return reply.code(err.httpStatus).send({
      error: {
        code: err.code,
        responseCode: err.responseCode,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
      requestId: request.id,
    });
  });

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: `No route for ${request.method} ${request.url}` } }));

  await app.register(healthRoutes);
  await app.register(posRoutes, { prefix: '/v1/pos' });
  await app.register(adminRoutes, { prefix: '/v1/admin' });

  return app;
}
