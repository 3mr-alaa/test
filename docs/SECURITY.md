# Security Model

This document states exactly what the switch protects, how, and what remains
your responsibility as the operator.

---

## 1. Threat model

| Asset | Threat | Control |
|---|---|---|
| PAN in transit | Interception | TLS 1.2+ on both front-ends; TLS to acquirers |
| PAN at rest | Database theft | AES-256-GCM envelope encryption; keyed blind index; `STORE_PAN=false` removes it entirely |
| PAN in logs | Accidental disclosure | Masking at the log layer — PAN is never written unmasked, anywhere |
| PIN | Recovery of the clear PIN | Never decrypted outside the HSM boundary; translated key-to-key; never logged |
| Terminal credentials | Replay, theft | HMAC request signing with timestamp + nonce; keys stored as a keyed index and ciphertext |
| Message integrity | Tampering on the ISO link | ISO 9797-1 retail MAC under a per-session TAK |
| Double charging | Retry storms, race conditions | Unique (terminal, STAN, business date); idempotency keys; row locks |
| Lost transactions | Acquirer timeout | Guaranteed reversal delivery with retry and backoff |
| Configuration drift | Unsafe production boot | Startup refuses to run without TLS, Redis, LMK and signing in production |

---

## 2. Key hierarchy

```
LMK  (Local Master Key — the HSM's own key; never leaves it)
 ├── TMK  per terminal, injected under dual control at deployment
 │     ├── TPK  session PIN key    — issued fresh at each logon, wrapped under the TMK
 │     └── TAK  session MAC key    — issued fresh at each logon, wrapped under the TMK
 └── ZPK  per acquirer zone PIN key — shared with the acquirer under a ZMK

MASTER_KEY (AES-256) — data at rest: card vault, terminal HMAC secrets
```

* Working keys are stored **wrapped under the LMK**, never in the clear.
* Every key carries a KCV so both ends can prove they hold the same key without
  exposing it.
* DES keys are parity-adjusted, as HSMs require.
* `SoftwareHsm` implements the whole hierarchy in process. It is correct and
  fully tested, and it is what the reference deployment uses. **A
  scheme-certified production deployment replaces it with a real HSM** (Thales
  payShield, Utimaco, Atalla) by implementing the `Hsm` interface in
  `src/security/hsm.ts` — every call site already goes through it, so nothing
  else changes.

### Key ceremony

1. Generate the TMK inside the HSM, or as *n* components held by *n* custodians.
2. Inject it into the terminal with the vendor's key-loading device, under dual
   control, and record the KCV.
3. Register it with the switch:
   `POST /v1/admin/terminals/{id}/keys/tmk` — with `{"components": ["…","…"]}`
   to import, or `{}` to have the switch generate one.
4. Verify the KCV printed by the terminal matches the KCV the switch returns.
5. From then on, session keys rotate automatically on every logon.

---

## 3. PIN handling

* The clear PIN exists only inside the PIN pad and inside the HSM boundary.
* The terminal sends an ISO 9564 format 0 PIN block encrypted under the TPK.
* The switch translates it TPK → acquirer ZPK without the clear block ever
  being logged, persisted or returned. Clear buffers are zeroised immediately.
* A translation failure returns a generic `63` — no detail, because a specific
  error message turns the switch into a PIN oracle.
* Formats 0, 1 and 3 are supported. Format 0 carries no integrity check: a
  wrong PAN yields a different but well-formed PIN. Only the issuer can verify
  a PIN, and that is by design.

## 4. Card data at rest

| Column | Content |
|---|---|
| `card_vault.pan_enc` | AES-256-GCM ciphertext with the key id embedded, AAD-bound |
| `card_vault.pan_index` | HMAC-SHA256 blind index — deduplicates cards without being searchable by PAN |
| `card_vault.pan_masked` | `411111******1111` — the only form that ever reaches a response or a log |
| `transactions.card_token` | Opaque token; transactions never hold a PAN |

`STORE_PAN=false` stops PAN ciphertext being written at all, leaving tokens and
masked values. That takes the database out of PCI DSS scope for cardholder data
at the cost of losing PAN-based dispute lookups.

`PAN_RETENTION_DAYS` bounds retention; `vault.purgeExpiredPans()` clears
ciphertext past the window while keeping tokens and masks intact.

## 5. Transport security

| Link | Requirement |
|---|---|
| POS → switch (REST) | TLS 1.2+, terminated at the switch or at a trusted proxy |
| POS → switch (ISO) | `ISO_TLS_ENABLED=true` in production; optional mutual TLS |
| Switch → acquirer (ISO) | `tls: true` in the acquirer config, with a pinned CA |
| Switch → acquirer (HTTP) | HTTPS, HMAC-signed requests |
| Switch → Postgres/Redis | Private network; `DB_SSL=true` for managed databases |

The process refuses to start in production when `ISO_TLS_ENABLED` is false,
`REQUIRE_REQUEST_SIGNATURE` is off, `REDIS_URL` is absent, or `LMK` is unset.

## 6. Application-layer authentication

REST: `X-Api-Key` identifies the terminal; `X-Signature` over
`METHOD\nPATH\nTIMESTAMP\nNONCE\nsha256(body)` proves integrity; the timestamp
window (±300 s) plus single-use nonces make replay impossible. API keys are
stored as a keyed blind index, so a database leak does not yield usable keys.
Optional per-terminal CIDR allow-lists add a network constraint.

ISO: terminals are identified by DE 41 and, when `require_mac` is set, every
message must carry a valid DE 128 MAC under the current TAK. Responses are
MAC'd with the same key.

Admin: a single `ADMIN_API_KEY`, compared in constant time. Bind the admin
listener to an internal network; every admin action is written to `audit_log`.

## 7. Logging and PCI DSS

The logger redacts by path and the ISO layer replaces sensitive elements before
anything reaches a log line:

* DE 2 → masked, DE 14/35/45/52/55 → `[REDACTED]`
* HTTP `authorization`, `x-api-key`, `x-signature` → `[REDACTED]`
* Errors never echo the request body

Mapping to the requirements most often audited:

| Requirement | Where it is met |
|---|---|
| 3.3 mask PAN on display | `maskPan()`, applied to every output path |
| 3.4 render PAN unreadable at rest | AES-256-GCM vault, or `STORE_PAN=false` |
| 3.5/3.6 key management | Wrapped keys, KCVs, rotation, dual-control import |
| 3.7 no PIN storage | PIN blocks are translated in memory and never persisted |
| 4.1 strong cryptography in transit | TLS 1.2+ enforced, production boot check |
| 8.x authentication | Per-terminal credentials, signed requests, no shared accounts |
| 10.x audit trails | `audit_log`, `transaction_events`, structured logs |

**This is engineering, not certification.** PCI DSS compliance also requires
network segmentation, a certified HSM, penetration testing, an approved QSA
assessment, and organisational controls. The switch is built so those are
achievable; it cannot grant them.

## 8. Reporting a vulnerability

Report privately to the switch operator's security contact. Do not include card
data or PIN blocks in the report.
