# Payment Switch

A production-ready payment switch: it accepts transactions from POS terminals
over **ISO 8583/TCP** or **REST/JSON**, authorises them against acquirers and
issuers, and guarantees that no customer is charged for a transaction the
terminal never completed.

```
   POS terminals                    Payment Switch                     Acquirers / issuers
 ┌────────────────┐        ┌──────────────────────────────┐        ┌────────────────────┐
 │ ISO 8583 / TCP │───────▶│  framing → codec → handler   │        │  ISO 8583 host     │
 │  (classic POS) │◀───────│                              │───────▶│  (persistent TCP)  │
 └────────────────┘        │        ┌───────────┐         │◀───────└────────────────────┘
                           │        │ processor │         │        ┌────────────────────┐
 ┌────────────────┐        │        └─────┬─────┘         │───────▶│  JSON / HTTPS      │
 │  REST / JSON   │───────▶│  auth → validate → tokenize  │◀───────│  processor         │
 │ (Android, web) │◀───────│  route → PIN translate       │        └────────────────────┘
 └────────────────┘        │  dispatch → reverse on doubt │        ┌────────────────────┐
                           └──────────────┬───────────────┘───────▶│  simulator (test)  │
                                          │                        └────────────────────┘
                              PostgreSQL (ledger, vault, config)
                              Redis (idempotency, replay locks)
```

## What it does

| Area | Capability |
|---|---|
| **Front-ends** | ISO 8583 over TCP (length-framed, TLS, MAC) and a signed REST/JSON API — both into one core |
| **Transactions** | Purchase, cashback, refund, void, reversal, pre-auth, capture, cash advance, balance inquiry, batch close |
| **Routing** | BIN-range routing table with scheme and currency qualifiers, priority ordering and automatic failover |
| **Acquirers** | Pluggable connectors: persistent ISO 8583 client, JSON/HTTPS, and an amount-driven simulator for certification |
| **Resilience** | Per-acquirer circuit breakers, enforced deadlines, graceful shutdown, guaranteed reversal delivery with backoff |
| **Money safety** | Unique (terminal, STAN, business date), idempotency keys, row-level locking on voids, automatic reversal on any unknown outcome |
| **Security** | TLS, HMAC-signed requests with replay protection, PIN block translation, retail MAC, AES-256-GCM card vault, key ceremony and session-key rotation |
| **Operations** | Prometheus metrics, structured redacted logs, health/readiness probes, audit trail, forward-only migrations, Docker and CI |

## Quick start

```bash
cp .env.example .env
# fill in the generated secrets
openssl rand -base64 32   # MASTER_KEY
openssl rand -hex 16      # LMK

docker compose up -d postgres redis
npm ci
npm run seed:dev          # merchant + terminal + simulator acquirer + BIN routes
npm run dev
```

`seed:dev` prints the terminal's `apiKey` and `hmacSecret`. Then:

```bash
curl -s http://localhost:8080/readyz
```

Send your first transaction with the reference client:

```ts
import { PosClient } from './examples/pos-client/pos-client.js';

const pos = new PosClient({
  baseUrl: 'http://localhost:8080',
  terminalId: 'TERM0001',
  apiKey: process.env.POS_API_KEY!,
  hmacSecret: process.env.POS_HMAC_SECRET!,
});

const result = await pos.purchase({
  stan: pos.nextStan(),
  amountMinor: 12550,                                  // 125.50
  track2: '4111111111111111=3012101000000000',
  entryMode: '051',
});

console.log(result.approved, result.responseCode, result.rrn, result.authCode);
```

## Documentation

| Document | Contents |
|---|---|
| [docs/POS-INTEGRATION.ar.md](docs/POS-INTEGRATION.ar.md) | **دليل الربط من نقطة البيع — عربي** |
| [docs/POS-INTEGRATION.md](docs/POS-INTEGRATION.md) | POS integration guide (English) |
| [docs/REST-API.md](docs/REST-API.md) | REST endpoint and error reference |
| [docs/ISO8583-SPEC.md](docs/ISO8583-SPEC.md) | ISO 8583 message specification with verified examples |
| [docs/SECURITY.md](docs/SECURITY.md) | Key hierarchy, PIN handling, PCI DSS mapping |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Deployment, monitoring, incident runbooks |

## Layout

```
src/
  config/        environment schema with production safety checks
  iso8583/       field dictionary, bitmaps, packer/unpacker, message model
  net/           TCP framing, inbound ISO server, ISO↔core handler
  api/           Fastify server, POS and admin routes, HMAC auth
  core/          processor, BIN router, response codes, circuit breaker,
                 key service, reversal worker
  connectors/    acquirer connectors (ISO 8583, HTTP, simulator) and registry
  security/      envelope crypto, TDEA, PIN blocks, retail MAC, HSM interface
  store/         Postgres pool, migrations, repositories, Redis abstraction
  observability/ redacting logger, Prometheus metrics
test/            110 tests: unit plus a full end-to-end suite over Postgres/Redis
examples/        reference POS client
```

## Testing

```bash
npm test          # needs Postgres and Redis (see TEST_DATABASE_URL / TEST_REDIS_URL)
npm run typecheck
```

The end-to-end suite boots the real switch on ephemeral ports and drives it
through both front-ends: approvals, declines, duplicate STANs, idempotent
replays, voids, refunds, reversals, an acquirer black hole that must produce an
automatic reversal, batch settlement, key exchange, and every authentication
failure mode.

## Before going live

This is a complete, working switch. Putting it into production against real card
schemes additionally requires, on your side:

* a certified **HSM** in place of `SoftwareHsm` (implement the `Hsm` interface —
  every call site already goes through it);
* acquirer/scheme **certification** of the message flows, and terminal
  certification of the device application;
* a **PCI DSS** assessment covering network segmentation, the key ceremony and
  organisational controls;
* real acquirer connection details, BIN tables and settlement agreements.

See [docs/SECURITY.md](docs/SECURITY.md) §7 for the detail.

## License

MIT
