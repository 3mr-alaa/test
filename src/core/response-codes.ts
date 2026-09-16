/** ISO 8583 DE 39 response codes with the message the POS should print. */
export const RESPONSE_CODES: Readonly<Record<string, { message: string; approved: boolean; retryable: boolean }>> = {
  '00': { message: 'Approved', approved: true, retryable: false },
  '01': { message: 'Refer to card issuer', approved: false, retryable: false },
  '03': { message: 'Invalid merchant', approved: false, retryable: false },
  '04': { message: 'Pick up card', approved: false, retryable: false },
  '05': { message: 'Do not honour', approved: false, retryable: false },
  '06': { message: 'Error', approved: false, retryable: false },
  '08': { message: 'Approved, identification required', approved: true, retryable: false },
  '10': { message: 'Approved for partial amount', approved: true, retryable: false },
  '12': { message: 'Invalid transaction', approved: false, retryable: false },
  '13': { message: 'Invalid amount', approved: false, retryable: false },
  '14': { message: 'Invalid card number', approved: false, retryable: false },
  '15': { message: 'No such issuer', approved: false, retryable: false },
  '19': { message: 'Re-enter transaction', approved: false, retryable: true },
  '21': { message: 'No action taken', approved: false, retryable: false },
  '25': { message: 'Unable to locate record', approved: false, retryable: false },
  '30': { message: 'Format error', approved: false, retryable: false },
  '34': { message: 'Suspected fraud', approved: false, retryable: false },
  '41': { message: 'Lost card', approved: false, retryable: false },
  '43': { message: 'Stolen card', approved: false, retryable: false },
  '51': { message: 'Insufficient funds', approved: false, retryable: false },
  '54': { message: 'Expired card', approved: false, retryable: false },
  '55': { message: 'Incorrect PIN', approved: false, retryable: false },
  '57': { message: 'Transaction not permitted to cardholder', approved: false, retryable: false },
  '58': { message: 'Transaction not permitted to terminal', approved: false, retryable: false },
  '61': { message: 'Exceeds withdrawal amount limit', approved: false, retryable: false },
  '62': { message: 'Restricted card', approved: false, retryable: false },
  '63': { message: 'Security violation', approved: false, retryable: false },
  '65': { message: 'Exceeds withdrawal frequency limit', approved: false, retryable: false },
  '68': { message: 'Response received too late', approved: false, retryable: true },
  '75': { message: 'PIN tries exceeded', approved: false, retryable: false },
  '76': { message: 'Invalid/nonexistent account', approved: false, retryable: false },
  '82': { message: 'Invalid CVV', approved: false, retryable: false },
  '85': { message: 'Not declined (account verification approved)', approved: true, retryable: false },
  '88': { message: 'Cryptographic failure', approved: false, retryable: false },
  '89': { message: 'Unacceptable PIN', approved: false, retryable: false },
  '91': { message: 'Issuer or switch inoperative', approved: false, retryable: true },
  '92': { message: 'Routing error — destination cannot be found', approved: false, retryable: true },
  '94': { message: 'Duplicate transaction', approved: false, retryable: false },
  '96': { message: 'System malfunction', approved: false, retryable: true },
  'Z1': { message: 'Offline declined', approved: false, retryable: false },
  'Z3': { message: 'Unable to go online, offline declined', approved: false, retryable: true },
};

export const APPROVED = '00';

export function isApproved(code: string | null | undefined): boolean {
  return !!code && (RESPONSE_CODES[code]?.approved ?? false);
}

export function isRetryable(code: string | null | undefined): boolean {
  return !!code && (RESPONSE_CODES[code]?.retryable ?? false);
}

export function describe(code: string | null | undefined): string {
  if (!code) return 'Unknown';
  return RESPONSE_CODES[code]?.message ?? `Declined (${code})`;
}

/**
 * Whether a failure leaves the acquirer in an unknown state and therefore
 * requires a reversal to be delivered. Timeouts and transport errors do;
 * a clean decline does not.
 */
export function requiresReversal(code: string | null | undefined): boolean {
  return code === '68' || code === '91' || code === '96' || code === null || code === undefined;
}
