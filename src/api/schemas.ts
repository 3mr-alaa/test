import { z } from 'zod';

const amountMinor = z.number().int().nonnegative().max(1_000_000_000_000);
const currency = z.string().regex(/^\d{3}$/, 'ISO 4217 numeric code, e.g. 818 for EGP');
const stan = z.string().regex(/^\d{6}$/, 'six digits');

/** Card presentation: exactly one of pan+expiry, track2, or cardToken. */
const cardFields = {
  pan: z.string().regex(/^\d{12,19}$/).optional(),
  expiry: z.string().regex(/^\d{4}$/, 'YYMM').optional(),
  track2: z.string().min(15).max(37).optional(),
  cardToken: z.string().min(8).max(64).optional(),
  pinBlock: z.string().regex(/^[0-9A-Fa-f]{16}$/).optional(),
  emvData: z.string().regex(/^[0-9A-Fa-f]{2,1998}$/).optional(),
  entryMode: z.string().regex(/^\d{2,3}$/).optional(),
  posConditionCode: z.string().regex(/^\d{2}$/).optional(),
};

const base = {
  stan,
  amountMinor,
  currency: currency.optional(),
  reference: z.string().max(99).optional(),
  invoiceNumber: z.string().max(20).optional(),
  localDate: z.string().regex(/^\d{4}$/).optional(),
  localTime: z.string().regex(/^\d{6}$/).optional(),
};

export const purchaseSchema = z.object({
  ...base,
  ...cardFields,
  cashbackMinor: amountMinor.optional(),
}).refine(
  (v) => Boolean(v.pan || v.track2 || v.cardToken),
  { message: 'One of pan, track2 or cardToken is required' },
);

export const refundSchema = purchaseSchema;

export const preAuthSchema = z.object({ ...base, ...cardFields });

export const captureSchema = z.object({
  ...base,
  originalRrn: z.string().length(12),
});

export const voidSchema = z.object({
  stan,
  originalRrn: z.string().length(12).optional(),
  originalStan: stan.optional(),
  amountMinor: amountMinor.optional(),
  reference: z.string().max(99).optional(),
}).refine((v) => Boolean(v.originalRrn || v.originalStan), {
  message: 'originalRrn or originalStan is required',
});

export const reversalSchema = voidSchema;

export const balanceInquirySchema = z.object({
  stan,
  currency: currency.optional(),
  ...cardFields,
}).refine((v) => Boolean(v.pan || v.track2 || v.cardToken), {
  message: 'One of pan, track2 or cardToken is required',
});

export const settlementSchema = z.object({
  stan,
  currency: currency.optional(),
});

export type PurchaseInput = z.infer<typeof purchaseSchema>;
export type VoidInput = z.infer<typeof voidSchema>;
