# Operations Runbook

## 1. Deploy

```bash
cp .env.example .env
# Generate real secrets — never reuse an example value
openssl rand -base64 32   # MASTER_KEY
openssl rand -hex 16      # LMK
openssl rand -base64 24   # ADMIN_API_KEY

npm ci
npm run build
npm start                 # migrations run automatically at boot
```

Container:

```bash
docker compose up -d --build
```

Production checklist before the first transaction:

- [ ] `NODE_ENV=production` (this switches on the safety checks)
- [ ] `MASTER_KEY` and `LMK` generated per environment and stored in a secrets manager
- [ ] `ISO_TLS_ENABLED=true` with a real certificate
- [ ] `REDIS_URL` set (required for cross-instance idempotency)
- [ ] `ADMIN_API_KEY` set; the admin path reachable only from an internal network
- [ ] Postgres backups with point-in-time recovery
- [ ] `/readyz` wired to the load balancer, `/metrics` scraped
- [ ] Alerts configured (§4)
- [ ] At least two acquirer routes per BIN range, for failover

## 2. Scale and topology

The switch is stateless — every durable fact lives in Postgres and Redis — so
run three or more instances behind a TCP/HTTP load balancer. Reversal workers on
each instance claim work with `FOR UPDATE SKIP LOCKED`, so they never duplicate
each other.

Sizing rule of thumb: one instance sustains roughly 500 transactions/second of
routing work; the real limit is the acquirer link and the database. Give
Postgres `max_connections ≥ instances × DB_POOL_MAX + headroom`.

Terminals on the ISO interface hold long-lived connections: configure the load
balancer with a TCP idle timeout above `ISO_IDLE_TIMEOUT_MS` and enable
connection draining so a deploy does not cut transactions.

## 3. Day-2 tasks

### Onboard a merchant and a terminal

```bash
curl -X POST $SWITCH/v1/admin/merchants -H "x-admin-key: $ADMIN" \
  -H 'content-type: application/json' \
  -d '{"merchantId":"MERCH0000000001","name":"Demo Store","mcc":"5411","city":"Cairo"}'

curl -X POST $SWITCH/v1/admin/terminals -H "x-admin-key: $ADMIN" \
  -H 'content-type: application/json' \
  -d '{"terminalId":"TERM0001","merchantId":"MERCH0000000001"}'
# -> returns apiKey and hmacSecret ONCE. Hand them to the terminal securely.

curl -X POST $SWITCH/v1/admin/terminals/TERM0001/keys/tmk -H "x-admin-key: $ADMIN" -d '{}'
```

### Add an acquirer and route traffic

```bash
curl -X POST $SWITCH/v1/admin/acquirers -H "x-admin-key: $ADMIN" \
  -H 'content-type: application/json' -d '{
    "code":"ACQ1","name":"Acquirer One","connector":"iso8583","timeoutMs":25000,
    "config":{"host":"10.0.5.10","port":5000,"tls":true,"caFile":"/certs/acq1-ca.pem"}}'

curl -X POST $SWITCH/v1/admin/routes -H "x-admin-key: $ADMIN" \
  -H 'content-type: application/json' \
  -d '{"binLow":"400000","binHigh":"499999","acquirerCode":"ACQ1","priority":10}'
```

Connectors reload immediately; the routing table also refreshes every 60 s on
every instance.

### Suspend a terminal

```bash
curl -X POST $SWITCH/v1/admin/terminals/TERM0001/status -H "x-admin-key: $ADMIN" \
  -H 'content-type: application/json' -d '{"status":"SUSPENDED"}'
```

### Rotate the master key

1. Keep the old key available to `CryptoService` as a previous key.
2. Set the new key as `MASTER_KEY` with a new `MASTER_KEY_ID`.
3. Re-encrypt in the background: read each `card_vault` row, decrypt with the
   old key id (embedded in the ciphertext), re-encrypt, write back.
4. Retire the old key once no ciphertext carries its id.

## 4. Monitoring

Key metrics (Prometheus, `/metrics`):

| Metric | Watch for |
|---|---|
| `psw_transactions_total{response_code}` | Approval-rate drop, spike in `91`/`96` |
| `psw_transaction_duration_seconds` | p95 over 3 s means terminals will start timing out |
| `psw_acquirer_duration_seconds{outcome}` | Acquirer latency and error rate |
| `psw_acquirer_circuit_state` | 2 = open: that acquirer is cut off |
| `psw_reversals_pending` | Anything above zero for more than a few minutes |
| `psw_iso_connections` | Sudden drop = terminals lost the link |
| `psw_errors_total{code}` | `SECURITY_VIOLATION` spikes suggest attack or key drift |

Suggested alerts:

```yaml
- alert: ReversalQueueStuck
  expr: psw_reversals_pending > 0
  for: 5m
- alert: AcquirerCircuitOpen
  expr: psw_acquirer_circuit_state == 2
  for: 1m
- alert: ApprovalRateDrop
  expr: |
    sum(rate(psw_transactions_total{response_code="00"}[10m]))
    / sum(rate(psw_transactions_total[10m])) < 0.7
  for: 10m
- alert: SwitchNotReady
  expr: up == 0 or probe_success{job="switch-readyz"} == 0
  for: 2m
```

## 5. Incident runbooks

### Reversals are piling up

```sql
SELECT id, rrn, terminal_id, amount_minor, reversal_attempts, reversal_reason, next_reversal_at
FROM transactions WHERE reversal_state = 'PENDING' ORDER BY requested_at;
```

1. Is the acquirer reachable? `GET /v1/admin/acquirers` shows health and circuit
   state.
2. If the acquirer is down, the queue drains itself once it returns — the worker
   retries with backoff.
3. `reversal_state = 'FAILED'` means attempts were exhausted. Those need a
   manual reversal with the acquirer and a note in `transaction_events`. Never
   simply mark them delivered.

### An acquirer is down

The circuit breaker opens after repeated failures and the switch fails over to
the next route by priority. If there is no second route, transactions decline
with `91`. Add a standby route *before* you need it.

### A terminal reports "duplicate" (94)

Its STAN counter reset or repeated. Check:

```sql
SELECT stan, count(*) FROM transactions
WHERE terminal_id = 'TERM0001' AND business_date = CURRENT_DATE
GROUP BY stan HAVING count(*) > 1;
```

Fix the counter on the device. Do not relax the constraint — it is the
double-charge guard.

### Batch totals do not reconcile

```sql
SELECT txn_type, status, count(*), sum(amount_minor)
FROM transactions WHERE batch_id = '<uuid>' GROUP BY 1, 2;
```

Compare against the terminal's report and the acquirer's file. Transactions in
`TIMEOUT` or `PENDING` are the usual cause — resolve those first.

### Suspected compromise of a terminal

1. `POST /v1/admin/terminals/{id}/status {"status":"SUSPENDED"}` — takes effect
   on the next request.
2. Re-issue credentials by recreating the terminal record.
3. Re-run the key ceremony for a new TMK.
4. Review `audit_log` and `transaction_events` for that terminal.

## 6. Backup and recovery

* Postgres: continuous archiving with PITR. The transaction table is the ledger
  — losing it means losing money.
* Redis holds only nonces and idempotency locks; it can be rebuilt empty, at the
  cost of a short replay window.
* `MASTER_KEY` and `LMK` must be backed up in a secrets manager or HSM backup.
  **Losing `MASTER_KEY` makes the card vault permanently unreadable.**

## 7. Upgrades

Migrations are forward-only, applied at boot inside an advisory lock, so a
rolling deploy is safe. Deploy one instance, confirm `/readyz` and the metrics,
then roll the rest. Old instances keep serving during the migration — never add
a destructive migration in the same release that deploys the code depending on it.
