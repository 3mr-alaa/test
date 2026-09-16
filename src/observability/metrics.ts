import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'psw_' });

export const txnTotal = new Counter({
  name: 'psw_transactions_total',
  help: 'Transactions processed by the switch',
  labelNames: ['type', 'channel', 'response_code', 'acquirer', 'scheme'],
  registers: [registry],
});

export const txnDuration = new Histogram({
  name: 'psw_transaction_duration_seconds',
  help: 'End-to-end transaction latency',
  labelNames: ['type', 'channel', 'acquirer'],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30],
  registers: [registry],
});

export const acquirerDuration = new Histogram({
  name: 'psw_acquirer_duration_seconds',
  help: 'Acquirer round-trip latency',
  labelNames: ['acquirer', 'outcome'],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30],
  registers: [registry],
});

export const acquirerCircuitState = new Gauge({
  name: 'psw_acquirer_circuit_state',
  help: 'Acquirer circuit breaker state (0=closed, 1=half-open, 2=open)',
  labelNames: ['acquirer'],
  registers: [registry],
});

export const isoConnections = new Gauge({
  name: 'psw_iso_connections',
  help: 'Open ISO 8583 terminal connections',
  registers: [registry],
});

export const isoMessages = new Counter({
  name: 'psw_iso_messages_total',
  help: 'ISO 8583 messages by MTI and direction',
  labelNames: ['mti', 'direction'],
  registers: [registry],
});

export const reversalsPending = new Gauge({
  name: 'psw_reversals_pending',
  help: 'Reversals awaiting delivery to the acquirer',
  registers: [registry],
});

export const reversalsTotal = new Counter({
  name: 'psw_reversals_total',
  help: 'Reversal outcomes',
  labelNames: ['reason', 'outcome'],
  registers: [registry],
});

export const errorsTotal = new Counter({
  name: 'psw_errors_total',
  help: 'Errors by code',
  labelNames: ['code', 'channel'],
  registers: [registry],
});
