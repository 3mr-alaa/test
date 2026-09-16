import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ApiContext } from '../context.js';
import { terminalsRepo } from '../../store/repositories/terminals.js';
import { safeEqual } from '../../security/crypto.js';
import { errors } from '../../util/errors.js';
import type { TerminalWithMerchant } from '../../store/types.js';

/**
 * POS authentication.
 *
 *   X-Terminal-Id   terminal identifier (DE 41)
 *   X-Api-Key       long-lived credential issued at provisioning
 *   X-Timestamp     unix seconds, must be within HMAC_MAX_SKEW_SECONDS
 *   X-Nonce         unique per request, replay-protected for the skew window
 *   X-Signature     hex HMAC-SHA256 over
 *                   METHOD \n PATH \n TIMESTAMP \n NONCE \n sha256hex(body)
 *
 * The API key alone is not enough: a captured request cannot be replayed and a
 * modified body invalidates the signature.
 */
export async function authenticatePos(
  ctx: ApiContext,
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<TerminalWithMerchant> {
  const header = (name: string) => {
    const value = request.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };

  const terminalId = header('x-terminal-id');
  const apiKey = header('x-api-key');
  if (!terminalId || !apiKey) throw errors.unauthorized('X-Terminal-Id and X-Api-Key are required');

  const terminal = await terminalsRepo.findByApiKeyIndex(ctx.crypto.blindIndex(apiKey, 'api-key'));
  if (!terminal || terminal.terminal_id !== terminalId) throw errors.unauthorized();
  if (terminal.status !== 'ACTIVE') throw errors.terminalDisabled(`Terminal is ${terminal.status}`);

  if (ctx.config.REQUIRE_REQUEST_SIGNATURE) {
    const timestamp = header('x-timestamp');
    const nonce = header('x-nonce');
    const signature = header('x-signature');
    if (!timestamp || !nonce || !signature) {
      throw errors.unauthorized('X-Timestamp, X-Nonce and X-Signature are required');
    }
    const skew = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
    if (!Number.isFinite(skew) || skew > ctx.config.HMAC_MAX_SKEW_SECONDS) {
      throw errors.unauthorized('Request timestamp is outside the accepted window');
    }
    if (!terminal.hmac_secret_enc) throw errors.unauthorized('Terminal has no signing secret provisioned');

    const secret = ctx.crypto.decryptToString(terminal.hmac_secret_enc, 'terminal-hmac');
    const rawBody = (request as { rawBody?: string }).rawBody ?? '';
    const bodyHash = createHash('sha256').update(rawBody).digest('hex');
    const canonical = [request.method.toUpperCase(), request.url.split('?')[0], timestamp, nonce, bodyHash].join('\n');
    const expected = ctx.crypto.hmacSha256(secret, canonical).toString('hex');

    if (!safeEqual(expected, signature.toLowerCase())) throw errors.unauthorized('Invalid request signature');

    // Replay protection: a nonce may be used once per skew window.
    const fresh = await ctx.kv.setIfAbsent(
      `nonce:${terminal.terminal_id}:${nonce}`, '1', ctx.config.HMAC_MAX_SKEW_SECONDS * 2);
    if (!fresh) throw errors.unauthorized('Nonce has already been used');
  }

  if (terminal.allowed_cidrs.length > 0) {
    const ip = request.ip;
    if (!terminal.allowed_cidrs.some((cidr) => ipMatches(ip, cidr))) {
      throw errors.unauthorized(`Terminal is not permitted from ${ip}`);
    }
  }

  request.terminal = terminal;
  return terminal;
}

export async function authenticateAdmin(ctx: ApiContext, request: FastifyRequest): Promise<void> {
  const configured = ctx.config.ADMIN_API_KEY;
  if (!configured) throw errors.unauthorized('Admin API is disabled (ADMIN_API_KEY not set)');
  const provided = request.headers['x-admin-key'];
  const value = Array.isArray(provided) ? provided[0] : provided;
  if (!value || !safeEqual(configured, value)) throw errors.unauthorized('Invalid admin key');
}

/** IPv4/IPv6 prefix match; a bare address means an exact match. */
export function ipMatches(ip: string, cidr: string): boolean {
  const normalised = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (!cidr.includes('/')) return normalised === cidr;
  const [range, bitsRaw] = cidr.split('/') as [string, string];
  const bits = Number(bitsRaw);
  if (range.includes(':') !== normalised.includes(':')) return false;

  if (!range.includes(':')) {
    const toInt = (addr: string) =>
      addr.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
    if (bits < 0 || bits > 32) return false;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (toInt(normalised) & mask) === (toInt(range) & mask);
  }
  // IPv6: compare the leading nibbles of the expanded address.
  const expand = (addr: string) => {
    const [head, tail] = addr.split('::');
    const headParts = head ? head.split(':') : [];
    const tailParts = tail ? tail.split(':') : [];
    const fill = Array(8 - headParts.length - tailParts.length).fill('0');
    return [...headParts, ...fill, ...tailParts]
      .map((part) => part.padStart(4, '0')).join('');
  };
  const nibbles = Math.floor(bits / 4);
  return expand(normalised).slice(0, nibbles) === expand(range).slice(0, nibbles);
}
