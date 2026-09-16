# REST API Reference

Base URL: `https://<switch-host>/v1`
Content type: `application/json; charset=utf-8`

Two surfaces:

* `/v1/pos/*` — the terminal-facing API (HMAC-signed, per-terminal credentials)
* `/v1/admin/*` — onboarding and configuration (admin key, internal network only)

---

## 1. Authentication

Every POS request carries six headers:

| Header | Value |
|---|---|
| `X-Terminal-Id` | Terminal identifier, e.g. `TERM0001` |
| `X-Api-Key` | Credential issued when the terminal was provisioned |
| `X-Timestamp` | Unix seconds — must be within ±300 s of switch time |
| `X-Nonce` | Unique per request (UUID v4). Reuse is rejected |
| `X-Signature` | Hex HMAC-SHA256, see below |
| `Idempotency-Key` | Optional but strongly recommended on every financial request |

### Signature

```
canonical = METHOD + "\n" +
            PATH (no query string) + "\n" +
            X-Timestamp + "\n" +
            X-Nonce + "\n" +
            sha256_hex(raw request body)      # sha256_hex("") for GET

X-Signature = hex( HMAC_SHA256(hmacSecret, canonical) )
```

Node.js:

```js
const bodyHash = createHash('sha256').update(body).digest('hex');
const canonical = ['POST', '/v1/pos/transactions/purchase', ts, nonce, bodyHash].join('\n');
const signature = createHmac('sha256', hmacSecret).update(canonical).digest('hex');
```

Java:

```java
String bodyHash = Hex.encode(MessageDigest.getInstance("SHA-256").digest(body.getBytes(UTF_8)));
String canonical = String.join("\n", "POST", path, ts, nonce, bodyHash);
Mac mac = Mac.getInstance("HmacSHA256");
mac.init(new SecretKeySpec(hmacSecret.getBytes(UTF_8), "HmacSHA256"));
String signature = Hex.encode(mac.doFinal(canonical.getBytes(UTF_8)));
```

The body must be hashed **exactly as sent** — sign the serialised string, then
send that same string.

### Why it matters

The API key alone identifies the terminal; the signature proves the request was
not modified and the timestamp + nonce stop it being replayed. A stolen log
line is useless to an attacker.

---

## 2. Money and codes

* All amounts are **integers in minor units**: `12550` = 125.50 EGP.
* Currency is the **ISO 4217 numeric code**: `818` EGP, `840` USD, `978` EUR.
* `stan` is a 6-digit counter, unique per terminal per business day.
* `responseCode` is the ISO 8583 DE 39 value — the same codes the ISO interface
  returns (see [ISO8583-SPEC.md §8](ISO8583-SPEC.md#8-response-codes-de-39)).

## 3. Result envelope

Every transaction endpoint returns the same object with **HTTP 200**, whether
the transaction was approved or declined:

```json
{
  "transactionId": "0f5a9f0c-4a2f-4f4a-9a0e-2d9a3c5b7e11",
  "rrn": "625914AB12CD",
  "stan": "000123",
  "approved": true,
  "responseCode": "00",
  "responseMessage": "Approved",
  "authCode": "A1B2C3",
  "amountMinor": 12550,
  "currency": "818",
  "cardMasked": "411111******1111",
  "cardScheme": "VISA",
  "acquirer": "ACQ1",
  "acquirerRef": "SIM625914AB12CD",
  "emvResponse": "8A023030",
  "balanceMinor": null,
  "batchNumber": 7,
  "type": "PURCHASE",
  "requestedAt": "2026-09-16T14:30:22.114Z",
  "respondedAt": "2026-09-16T14:30:22.732Z"
}
```

**A decline is not an HTTP error.** Check `approved` / `responseCode`, not the
status code.

## 4. Error envelope

Validation, authentication and routing failures return 4xx/5xx with:

```json
{
  "error": {
    "code": "FORMAT_ERROR",
    "responseCode": "30",
    "message": "Request validation failed",
    "details": [{ "field": "amountMinor", "message": "Expected number" }]
  },
  "requestId": "req_k3n9xq2p8a"
}
```

| HTTP | `code` | DE 39 | Meaning |
|---|---|---|---|
| 400 | `FORMAT_ERROR` | 30 | Malformed request |
| 400 | `INVALID_TRANSACTION` | 12 | Not valid for this state (e.g. double void) |
| 400 | `INVALID_AMOUNT` | 13 | Amount zero, negative or over a limit |
| 400 | `INVALID_CARD` | 14 | Luhn failure or unknown token |
| 400 | `EXPIRED_CARD` | 54 | Card expired |
| 401 | `UNAUTHORIZED` | 63 | Bad key, signature, timestamp or nonce |
| 403 | `TERMINAL_DISABLED` | 62 | Terminal or merchant not active |
| 404 | `NOT_FOUND` | 25 | Original transaction not found |
| 409 | `DUPLICATE` | 94 | STAN or idempotency key reused |
| 429 | `RATE_LIMITED` | 96 | Too many requests |
| 502 | `NO_ROUTE` | 92 | No acquirer for this BIN |
| 502 | `ACQUIRER_UNAVAILABLE` | 91 | Acquirer down / circuit open |
| 504 | `ACQUIRER_TIMEOUT` | 68 | Unknown outcome — **reverse before retrying** |
| 500 | `SYSTEM_ERROR` | 96 | Unexpected failure — **reverse before retrying** |

---

## 5. POS endpoints

### POST /v1/pos/transactions/purchase

```json
{
  "stan": "000123",
  "amountMinor": 12550,
  "currency": "818",
  "track2": "4111111111111111=3012101000000000",
  "entryMode": "051",
  "pinBlock": "9E2A1B4C5D6E7F80",
  "emvData": "9F2608A1B2...",
  "cashbackMinor": 0,
  "invoiceNumber": "INV-9931",
  "reference": "table-12"
}
```

Card presentation — supply exactly one:

| Field | Use |
|---|---|
| `track2` | Swipe or chip-derived track 2 (preferred: carries the expiry) |
| `pan` + `expiry` | Manual entry / e-commerce (`expiry` is `YYMM`) |
| `cardToken` | Card on file — token returned by a previous transaction |

Optional: `pinBlock` (16 hex, ISO 9564 format 0 under the TPK), `emvData` (DE 55
as hex), `entryMode` (DE 22), `posConditionCode` (DE 25), `cashbackMinor`.

### POST /v1/pos/transactions/refund

Same body as purchase. A refund is an independent credit — it does not need the
original transaction and can be sent on any day.

### POST /v1/pos/transactions/void

```json
{ "stan": "000124", "originalRrn": "625914AB12CD" }
```

Cancels an **approved transaction in the open batch** for the full amount.
`originalStan` may be used instead of `originalRrn` (same business day). A
second void of the same transaction returns `INVALID_TRANSACTION` / `12`.

### POST /v1/pos/transactions/reversal

Same body as void. Use this when the terminal **did not receive an answer**.
The switch accepts it even when it has no record of a completed transaction and
guarantees delivery to the acquirer. Safe to repeat.

### POST /v1/pos/transactions/preauth · /capture

```json
{ "stan": "000130", "amountMinor": 50000, "track2": "..." }
{ "stan": "000131", "amountMinor": 47500, "originalRrn": "625914AB12CD" }
```

Reserve funds, then capture the final amount (equal or lower).

### POST /v1/pos/transactions/cash-advance · /balance-inquiry

Cash advance takes the purchase body. Balance inquiry takes card fields only
and returns `balanceMinor`.

### POST /v1/pos/batches/close

```json
{ "stan": "000199", "currency": "818" }
```

Closes the open batch, sends settlement advice to every acquirer, and opens the
next batch. The response `details` carries `saleCount`, `saleAmount`,
`refundCount`, `refundAmount`, `netAmount`, `closedBatch`, `newBatch` — compare
them with the terminal's own totals before clearing the device.

### POST /v1/pos/terminals/logon

Call at start of day and after any `63`. Returns merchant data, the open batch
number and — when key management is enabled — fresh session keys:

```json
{
  "terminalId": "TERM0001",
  "merchantId": "MERCH0000000001",
  "merchantName": "Demo Store",
  "currency": "818",
  "batchNumber": 7,
  "requirePin": false,
  "requireMac": false,
  "serverTime": "2026-09-16T14:20:00.000Z",
  "keys": {
    "tpk": { "cryptogram": "9E2A1B4C5D6E7F80…", "kcv": "A1B2C3" },
    "tak": { "cryptogram": "1122334455667788…", "kcv": "D4E5F6" },
    "tmkKcv": "112233"
  }
}
```

### POST /v1/pos/echo

Liveness check. Returns `{ "ok": true, "serverTime": "…" }`.

### GET /v1/pos/transactions/:idOrRrn

Fetch one transaction by `transactionId` or RRN. Scoped to your terminal — use
it to resolve an unknown outcome before reversing.

### GET /v1/pos/transactions?limit=50&offset=0

Recent transactions for the terminal, newest first.

### GET /v1/pos/batches/current

`{ "batchNumber": 7, "openedAt": "…", "totals": { … } }`

---

## 6. Admin endpoints

All require `X-Admin-Key: <ADMIN_API_KEY>`. Every call is written to
`audit_log`.

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/admin/merchants` | Create a merchant |
| GET | `/v1/admin/merchants` | List merchants |
| POST | `/v1/admin/terminals` | Create a terminal — **returns the API key and HMAC secret once** |
| GET | `/v1/admin/terminals` | List terminals |
| POST | `/v1/admin/terminals/:id/status` | `ACTIVE` / `SUSPENDED` / `DECOMMISSIONED` |
| POST | `/v1/admin/terminals/:id/keys/tmk` | Generate a TMK, or import one from components |
| POST | `/v1/admin/acquirers` | Create/update an acquirer (hot-reloads connectors) |
| GET | `/v1/admin/acquirers` | List acquirers with health and circuit state |
| POST | `/v1/admin/routes` | Add a BIN route |
| GET | `/v1/admin/routes` | List routes |
| DELETE | `/v1/admin/routes/:id` | Remove a route |
| GET | `/v1/admin/transactions/:idOrRrn` | Full transaction record |
| GET | `/v1/admin/reversals/pending` | Reversal queue depth |

Terminal creation:

```bash
curl -X POST https://switch.internal/v1/admin/terminals \
  -H 'x-admin-key: ****' -H 'content-type: application/json' \
  -d '{"terminalId":"TERM0001","merchantId":"MERCH0000000001","requirePin":false}'
```

```json
{
  "terminalId": "TERM0001",
  "merchantId": "MERCH0000000001",
  "credentials": {
    "apiKey": "psk_…",
    "hmacSecret": "…",
    "note": "Store these now — the switch keeps only a keyed index and an encrypted copy."
  }
}
```

Acquirer definitions:

```jsonc
// ISO 8583 host
{ "code": "ACQ1", "name": "Acquirer One", "connector": "iso8583", "timeoutMs": 25000,
  "config": { "host": "10.0.5.10", "port": 5000, "tls": true, "caFile": "/certs/acq1-ca.pem",
              "acquirerInstitutionId": "12345678901", "zpkWrapped": "…", "pinBlockFormat": "0" } }

// JSON/HTTPS processor
{ "code": "ACQ2", "name": "Acquirer Two", "connector": "http", "timeoutMs": 20000,
  "config": { "baseUrl": "https://api.acquirer.example", "authPath": "/v1/authorize",
              "reversalPath": "/v1/reverse", "apiKey": "…", "hmacSecret": "…",
              "responseCodeMap": { "APPROVED": "00", "DECLINED": "05" } } }
```

Routing (most specific and lowest `priority` wins; add a second route with a
higher `priority` for automatic failover):

```json
{ "binLow": "400000", "binHigh": "499999", "acquirerCode": "ACQ1", "scheme": "VISA", "priority": 10 }
```

---

## 7. Operational endpoints

| Path | Purpose |
|---|---|
| `GET /healthz` | Liveness — always 200 while the process runs |
| `GET /readyz` | Readiness — 503 unless database, Redis, routes and acquirers are all usable |
| `GET /metrics` | Prometheus exposition |
| `GET /version` | Build/environment information |

Point the load balancer at `/readyz`, not `/healthz`.
