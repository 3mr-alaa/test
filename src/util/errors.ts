/**
 * Domain errors. Every error carries an ISO 8583 DE-39 response code so that a
 * failure anywhere in the stack can still be answered with a well-formed
 * response to the POS instead of a dropped connection.
 */
export class SwitchError extends Error {
  readonly responseCode: string;
  readonly httpStatus: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(opts: {
    message: string;
    code: string;
    responseCode: string;
    httpStatus?: number;
    details?: unknown;
  }) {
    super(opts.message);
    this.name = 'SwitchError';
    this.code = opts.code;
    this.responseCode = opts.responseCode;
    this.httpStatus = opts.httpStatus ?? 400;
    this.details = opts.details;
  }
}

export const errors = {
  formatError: (message: string, details?: unknown) =>
    new SwitchError({ message, code: 'FORMAT_ERROR', responseCode: '30', httpStatus: 400, details }),
  invalidTransaction: (message: string, details?: unknown) =>
    new SwitchError({ message, code: 'INVALID_TRANSACTION', responseCode: '12', httpStatus: 400, details }),
  invalidAmount: (message = 'Invalid amount') =>
    new SwitchError({ message, code: 'INVALID_AMOUNT', responseCode: '13', httpStatus: 400 }),
  invalidCard: (message = 'Invalid card number') =>
    new SwitchError({ message, code: 'INVALID_CARD', responseCode: '14', httpStatus: 400 }),
  expiredCard: (message = 'Expired card') =>
    new SwitchError({ message, code: 'EXPIRED_CARD', responseCode: '54', httpStatus: 400 }),
  unauthorized: (message = 'Terminal authentication failed') =>
    new SwitchError({ message, code: 'UNAUTHORIZED', responseCode: '63', httpStatus: 401 }),
  terminalDisabled: (message = 'Terminal is not active') =>
    new SwitchError({ message, code: 'TERMINAL_DISABLED', responseCode: '62', httpStatus: 403 }),
  duplicate: (message = 'Duplicate transaction') =>
    new SwitchError({ message, code: 'DUPLICATE', responseCode: '94', httpStatus: 409 }),
  notFound: (message = 'Original transaction not found') =>
    new SwitchError({ message, code: 'NOT_FOUND', responseCode: '25', httpStatus: 404 }),
  noRoute: (message = 'No route available for this card') =>
    new SwitchError({ message, code: 'NO_ROUTE', responseCode: '92', httpStatus: 502 }),
  acquirerTimeout: (message = 'Acquirer did not respond in time') =>
    new SwitchError({ message, code: 'ACQUIRER_TIMEOUT', responseCode: '68', httpStatus: 504 }),
  acquirerUnavailable: (message = 'Acquirer unavailable') =>
    new SwitchError({ message, code: 'ACQUIRER_UNAVAILABLE', responseCode: '91', httpStatus: 502 }),
  securityViolation: (message = 'MAC / PIN security check failed') =>
    new SwitchError({ message, code: 'SECURITY_VIOLATION', responseCode: '63', httpStatus: 401 }),
  systemError: (message = 'System malfunction', details?: unknown) =>
    new SwitchError({ message, code: 'SYSTEM_ERROR', responseCode: '96', httpStatus: 500, details }),
  rateLimited: (message = 'Too many requests') =>
    new SwitchError({ message, code: 'RATE_LIMITED', responseCode: '96', httpStatus: 429 }),
};

export function toSwitchError(err: unknown): SwitchError {
  if (err instanceof SwitchError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return errors.systemError(message);
}
