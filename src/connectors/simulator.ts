import { generateAuthCode } from '../util/id.js';
import { sleep } from '../util/time.js';
import type { AcquirerConnector, AcquirerRequest, AcquirerResponse } from './types.js';

/**
 * Deterministic acquirer simulator for development, CI and terminal
 * certification runs. Behaviour is driven by the transaction amount so a test
 * script can provoke any response code without touching configuration:
 *
 *   amount ending 00  -> approved
 *   amount minor 5100 -> 51 insufficient funds
 *   amount minor 5500 -> 55 incorrect PIN
 *   amount minor 9100 -> 91 issuer inoperative
 *   amount minor 9600 -> 96 system malfunction
 *   amount minor 6800 -> no response at all (drives the reversal path)
 *   any other amount  -> approved
 */
export class SimulatorConnector implements AcquirerConnector {
  readonly code: string;
  readonly name: string;
  private readonly latencyMs: number;

  constructor(code = 'SIM', config: Record<string, unknown> = {}) {
    this.code = code;
    this.name = (config.name as string) ?? 'Simulator';
    this.latencyMs = Number(config.latencyMs ?? 40);
  }

  async send(request: AcquirerRequest): Promise<AcquirerResponse> {
    await sleep(this.latencyMs);
    const trigger = request.amountMinor % 10_000;

    switch (trigger) {
      case 5_100: return { responseCode: '51', acquirerRef: request.rrn };
      case 5_500: return { responseCode: '55', acquirerRef: request.rrn };
      case 5_400: return { responseCode: '54', acquirerRef: request.rrn };
      case 9_100: return { responseCode: '91', acquirerRef: request.rrn };
      case 9_600: return { responseCode: '96', acquirerRef: request.rrn };
      case 6_800: {
        // Simulate a black hole: the caller's timeout fires and a reversal is queued.
        await sleep(60_000);
        return { responseCode: '96' };
      }
      default:
        return {
          responseCode: '00',
          authCode: generateAuthCode(),
          acquirerRef: `SIM${request.rrn}`,
          emvResponse: request.emvData ? '8A023030' : null,
          balanceMinor: request.txnType === 'BALANCE_INQUIRY' ? 125_000 : null,
        };
    }
  }

  async reverse(request: AcquirerRequest): Promise<AcquirerResponse> {
    await sleep(this.latencyMs);
    return { responseCode: '00', acquirerRef: `SIMREV${request.rrn}` };
  }

  async settle(): Promise<AcquirerResponse> {
    await sleep(this.latencyMs);
    return { responseCode: '00' };
  }

  async isHealthy(): Promise<boolean> {
    return true;
  }
}
