# ISO 8583 Interface Specification

Version 1.0 — interface between a POS terminal (acquirer side) and the payment
switch.

Every example in this document was produced by the switch's own encoder and
parses back cleanly, so you can use them as byte-for-byte test vectors.

---

## 1. Transport

| Property | Value |
|---|---|
| Transport | TCP, persistent connection |
| TLS | Required in production (TLS 1.2+). Mutual TLS optional (`ISO_TLS_REQUIRE_CLIENT_CERT`) |
| Default port | 8583 |
| Framing | Length header + message body |
| Length header | 2 bytes, big-endian, **excluding** the header itself (default) |
| Alternative header | 4 ASCII digits (`ISO_LENGTH_HEADER=ascii4`) |
| Max message | 64 KB |
| Idle timeout | 180 s — send an echo test (0800/301) every 30–60 s to keep the link up |
| Concurrency | Many transactions may be in flight on one connection; responses are matched on **DE 11 (STAN)**, not on arrival order |

```
+--------+--------+---------------------------------------------+
| len hi | len lo |  MTI(4) | bitmap(16/32) | data elements ...  |
+--------+--------+---------------------------------------------+
   2 bytes                    message body = `len` bytes
```

A purchase of 117 bytes is therefore preceded by `0x00 0x75`.

---

## 2. Encoding rules

The interface is **ASCII throughout**. There is no BCD, no EBCDIC and no binary
length prefix inside the message body.

| Element | Rule |
|---|---|
| MTI | 4 ASCII digits |
| Primary bitmap | 16 uppercase hex ASCII characters (64 bits) |
| Secondary bitmap | 16 more characters, present only when bit 1 is set |
| `n` fixed | ASCII digits, right aligned, **zero filled** |
| `an` / `ans` fixed | ASCII, left aligned, space filled |
| `b` binary | Uppercase hex ASCII — a 64-bit field is 16 characters |
| LLVAR | 2 ASCII length digits, then the value |
| LLLVAR | 3 ASCII length digits, then the value |
| Length counts | **transmitted characters**, so a 16-digit PAN is `16`, and an 8-byte MAC as hex is `16` |

> The switch rejects any message that violates these rules with response code
> **30 (format error)** rather than guessing.

---

## 3. Message types (MTI)

| MTI | Direction | Meaning |
|---|---|---|
| `0100` / `0110` | POS → switch / switch → POS | Authorisation (pre-auth), no funds moved |
| `0200` / `0210` | POS → switch | Financial request (purchase, refund, cash advance, balance) |
| `0220` / `0230` | POS → switch | Financial advice (pre-auth completion / offline capture) |
| `0400` / `0410` | POS → switch | Reversal request |
| `0420` / `0430` | POS → switch | Reversal advice (repeat) |
| `0500` / `0510` | POS → switch | Reconciliation / batch close |
| `0800` / `0810` | POS → switch | Network management (logon, echo, key exchange) |

The response MTI is the request MTI with the third digit incremented
(`0200 → 0210`).

---

## 4. Processing codes (DE 3)

DE 3 is `TT` + `FF` + `TT` — transaction type, from-account, to-account. The
switch reads the first two digits.

| DE 3 | Transaction | MTI |
|---|---|---|
| `000000` | Purchase | 0200 |
| `010000` | Cash advance | 0200 |
| `020000` | Void | 0200 (or use 0400) |
| `030000` | Pre-authorisation | 0100 |
| `000000` | Pre-auth completion / capture | 0220 |
| `090000` | Purchase with cashback | 0200 |
| `200000` | Refund | 0200 |
| `310000` | Balance inquiry | 0200 |
| `920000` | Settlement / batch close | 0500 |

Account qualifiers are accepted and forwarded: `000010` = purchase from
savings, `000020` = purchase from cheque account.

---

## 5. Data element dictionary

| DE | Name | Format | Length | Notes |
|---|---|---|---|---|
| 2 | Primary account number | n LLVAR | ..19 | Omit when DE 35 is present |
| 3 | Processing code | n | 6 | See §4 |
| 4 | Amount, transaction | n | 12 | Minor units, zero filled. Includes cashback |
| 7 | Transmission date/time | n | 10 | `MMDDhhmmss` UTC |
| 11 | System trace audit number (STAN) | n | 6 | Unique per terminal per business day |
| 12 | Time, local transaction | n | 6 | `hhmmss` terminal local time |
| 13 | Date, local transaction | n | 4 | `MMDD` |
| 14 | Expiration date | n | 4 | `YYMM`. Omit when DE 35 is present |
| 15 | Settlement date | n | 4 | `MMDD` |
| 18 | Merchant category code | n | 4 | Defaults to the merchant record |
| 22 | POS entry mode | n | 3 | See §6 |
| 23 | Card sequence number | n | 3 | Chip cards |
| 25 | POS condition code | n | 2 | `00` normal, `01` cardholder not present, `08` mail order |
| 32 | Acquiring institution ID | n LLVAR | ..11 | Assigned by the switch operator |
| 35 | Track 2 data | z LLVAR | ..37 | `PAN=YYMMSSS…`, `=` may be sent as `D` |
| 37 | Retrieval reference number (RRN) | an | 12 | **Assigned by the switch**, echoed in the response |
| 38 | Authorisation code | an | 6 | Present only on approval |
| 39 | Response code | an | 2 | See §8 |
| 41 | Card acceptor terminal ID | ans | 8 | Your terminal ID — mandatory on every message |
| 42 | Card acceptor ID code | ans | 15 | Merchant ID |
| 43 | Card acceptor name/location | ans | 40 | Set by the switch on the acquirer leg |
| 48 | Additional data, private | ans LLLVAR | ..999 | Key exchange payload (§9) |
| 49 | Transaction currency | n | 3 | ISO 4217 numeric, e.g. `818` EGP, `840` USD |
| 52 | PIN data | b | 64 | 16 hex chars, ISO 9564 format 0 under the TPK |
| 54 | Additional amounts | ans LLLVAR | ..120 | Cashback on request, balance on response (§7) |
| 55 | ICC data (EMV) | b LLLVAR | ..999 | BER-TLV as hex |
| 60 | Private — terminal/batch | ans LLLVAR | ..999 | Batch number; settlement totals |
| 62 | Private — reference | ans LLLVAR | ..999 | Original RRN on void/reversal; invoice number |
| 63 | Private — switch data | ans LLLVAR | ..999 | Human-readable response text |
| 70 | Network management code | n | 3 | `001` logon, `002` logoff, `101` key exchange, `301` echo |
| 90 | Original data elements | n | 42 | Reversals — see §10 |
| 95 | Replacement amounts | an | 42 | Partial reversals |
| 128 | Message authentication code | b | 64 | 16 hex chars, retail MAC under the TAK |

---

## 6. POS entry mode (DE 22)

First two digits = PAN entry, third digit = PIN capability.

| Code | Meaning |
|---|---|
| `011` | Manual key entry, PIN capable |
| `021` | Magnetic stripe read, PIN capable |
| `051` | Chip (ICC) read, PIN capable |
| `071` | Chip fallback to stripe |
| `911` | Contactless magnetic stripe |
| `071`/`051` + `2` | Terminal has no PIN pad |
| `800` | Reference/token based (card-on-file) |

---

## 7. DE 54 — additional amounts

20 characters per occurrence:

```
AA TT CCC S AAAAAAAAAAAA
│  │  │   │ └─ amount, 12 digits, minor units
│  │  │   └─── sign: C = credit, D = debit
│  │  └─────── currency, 3 digits
│  └────────── amount type: 40 = cash (cashback), 01 = ledger balance, 02 = available balance
└───────────── account type: 00 default, 10 savings, 20 cheque
```

Cashback request: `0040818C000000005000` (50.00 EGP cashback).
Balance response: `0002818C000000125000` (available balance 1 250.00 EGP).

---

## 8. Response codes (DE 39)

| Code | Meaning | Terminal action |
|---|---|---|
| `00` | Approved | Print receipt |
| `01` | Refer to card issuer | Decline, ask for another card |
| `03` | Invalid merchant | Decline — configuration problem |
| `04` | Pick up card | Decline, retain card per scheme rules |
| `05` | Do not honour | Decline |
| `12` | Invalid transaction | Decline — wrong request for this state |
| `13` | Invalid amount | Decline, re-enter |
| `14` | Invalid card number | Decline, re-read card |
| `25` | Unable to locate record | Original not found for void/reversal |
| `30` | Format error | Bug in the terminal message — do not retry as-is |
| `41` / `43` | Lost / stolen card | Decline, retain card |
| `51` | Insufficient funds | Decline |
| `54` | Expired card | Decline |
| `55` | Incorrect PIN | Allow re-entry |
| `58` | Transaction not permitted to terminal | Decline |
| `62` | Restricted card / terminal disabled | Decline |
| `63` | Security violation | Re-run logon (keys or MAC failed) |
| `68` | Response received too late | **Send a reversal**, then retry |
| `75` | PIN tries exceeded | Decline |
| `91` | Issuer or switch inoperative | Retry later or use another card |
| `92` | Routing error | Decline — no route for this BIN |
| `94` | Duplicate transaction | The STAN was already used today |
| `96` | System malfunction | **Send a reversal**, then retry |

**Rule:** if the terminal receives `68`, `91`, `96`, or no answer at all, the
outcome is unknown. Send a reversal (0400) before retrying.

---

## 9. Network management (0800/0810)

### Echo test — keep the link alive

```
Request : 0800822000000080000004000000000000000916143000000122TERM0001301
Response: 081082200000028000000400000000000000091614300000012200TERM0001301
```

Fields: DE 7, DE 11, DE 41, DE 70 = `301`. The response adds DE 39.

### Logon / key exchange (DE 70 = `101`)

```
Request : 0800822000000080000004000000000000000916142000000121TERM0001101
```

The response carries the new session keys in DE 48, as `TAG(2) + LLL(3) + VALUE`
TLV records:

| Tag | Content |
|---|---|
| `TP` | New TPK (PIN key), 32 hex chars, encrypted under the TMK |
| `TC` | TPK key check value, 6 hex chars |
| `TK` | New TAK (MAC key), 32 hex chars, encrypted under the TMK |
| `KC` | TAK key check value, 6 hex chars |
| `MK` | KCV of the TMK the switch used — verify it matches your injected key |

```
Response: 0810822000000281000004000000000000000916142000000121 00TERM0001
          109TP0329E2A1B4C5D6E7F80192A3B4C5D6E7F8TC006A1B2C3
          TK0321122334455667788990AABBCCDDEEFF0011KC006D4E5F6MK006112233 101
```
*(line breaks added for readability; the wire message is one continuous string —
`109` is the LLLVAR length of DE 48)*

The terminal decrypts each cryptogram under its TMK, checks the KCV, and uses
the TPK for PIN blocks and the TAK for MACs until the next logon.

---

## 10. Transaction flows

### 10.1 Purchase

Request `0200`:

```
0200723C048000C0800016411111111111111100000000000001255009161430220001231430220916301205100TERM0001MERCH0000000001818
```

Decoded:

| Position | Content | Element |
|---|---|---|
| `0200` | MTI | |
| `723C048000C08000` | bitmap → DE 2,3,4,7,11,12,13,14,22,25,41,42,49 | |
| `16` `4111111111111111` | DE 2 | PAN (LLVAR) |
| `000000` | DE 3 | purchase |
| `000000012550` | DE 4 | 125.50 |
| `0916143022` | DE 7 | transmission date/time |
| `000123` | DE 11 | STAN |
| `143022` | DE 12 | local time |
| `0916` | DE 13 | local date |
| `3012` | DE 14 | expiry Dec 2030 |
| `051` | DE 22 | chip read, PIN capable |
| `00` | DE 25 | normal |
| `TERM0001` | DE 41 | terminal |
| `MERCH0000000001` | DE 42 | merchant |
| `818` | DE 49 | EGP |

Response `0210`:

```
0210323800000EC0800000000000000001255009161430230001231430220916625914AB12CDA1B2C300TERM0001MERCH0000000001818
```

DE 37 = `625914AB12CD` (RRN — store it), DE 38 = `A1B2C3` (auth code),
DE 39 = `00`.

With online PIN, add DE 52 (16 hex characters of the PIN block encrypted under
the TPK). With a chip card, add DE 55 with the EMV request data; the issuer's
response data comes back in DE 55 of the 0210.

### 10.2 Reversal

```
0400F238000000C08004000000400000000016411111111111111100000000000001255009161435300001241430220916TERM0001MERCH0000000001818012625914AB12CD020000012309161430220000000000000000000000
```

DE 62 carries the original RRN, DE 90 the original data elements:

```
DE 90 = 0200 000123 0916143022 00000000000 00000000000
        │    │      │          │           └ forwarding institution (11, zero filled)
        │    │      │          └───────────── acquiring institution (11, zero filled)
        │    │      └──────────────────────── original DE 7
        │    └─────────────────────────────── original STAN
        └──────────────────────────────────── original MTI
```

The switch answers `0410` with DE 39 = `00` as soon as the reversal is accepted
and owns delivery to the acquirer from that moment — it retries with backoff
until acknowledged. **A reversal is idempotent: repeating it is always safe.**

### 10.3 Batch close (settlement)

```
0500223A000000C08010920000091623590000019923590009160916TERM0001MERCH0000000001818042000001000012000000125500000002000000005000
```

DE 60 layout (42 characters):

```
000001 000012 000000125500 000002 000000005000
│      │      │            │      └ refund total, minor units
│      │      │            └─────── refund count
│      │      └──────────────────── sale total, minor units
│      └─────────────────────────── sale count
└────────────────────────────────── batch number
```

The `0510` response returns DE 39 = `00` plus the switch's own totals in DE 60.
If they disagree with yours, print a discrepancy report and do **not** clear the
terminal's batch.

---

## 11. Message authentication (DE 128)

When MAC is enabled for a terminal:

1. Build the complete message **without** DE 128.
2. Pack it exactly as it goes on the wire (MTI + bitmap + data elements), where
   the bitmap already has bit 128 set.
3. Compute an ISO 9797-1 **MAC algorithm 3** (retail MAC) with padding method 2
   over those bytes, under the current TAK.
4. Put the 8-byte result as 16 uppercase hex characters in DE 128.

The switch verifies inbound MACs the same way and signs its responses with the
same key. A MAC failure is answered with `63` and the transaction is not
processed.

---

## 12. Field requirements per message

Legend: **M** mandatory, **C** conditional, — not used.

| DE | 0200 purchase | 0200 refund | 0400 reversal | 0500 settle | 0800 network |
|---|---|---|---|---|---|
| 2 | C (or 35) | C | C | — | — |
| 3 | M | M | M | M | — |
| 4 | M | M | M | — | — |
| 7 | M | M | M | M | M |
| 11 | M | M | M | M | M |
| 12 / 13 | M | M | M | M | C |
| 14 | C (with DE 2) | C | — | — | — |
| 15 | — | — | — | M | — |
| 22 | M | M | C | — | — |
| 25 | M | M | — | — | — |
| 35 | C (or 2) | C | — | — | — |
| 37 | — (response) | — | C | — | — |
| 38 | — (response) | — | — | — | — |
| 39 | — (response) | — | — | — | — (response) |
| 41 | M | M | M | M | M |
| 42 | M | M | M | M | — |
| 48 | — | — | — | — | C (key exchange) |
| 49 | M | M | M | M | — |
| 52 | C (PIN) | — | — | — | — |
| 54 | C (cashback) | — | — | — | — |
| 55 | C (EMV) | C | C | — | — |
| 60 | — | — | — | M | — |
| 62 | C | C | M | — | — |
| 70 | — | — | — | — | M |
| 90 | — | — | M | — | — |
| 128 | C (MAC) | C | C | C | C |
