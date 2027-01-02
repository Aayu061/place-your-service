import { roundMoney } from '../utils/money.js';
import { z } from 'zod';

export const listPaymentsSchema = {
  query: z.object({
    status: z.enum(['PENDING', 'PARTIALLY_PAID', 'PAID', 'FAILED', 'REFUNDED']).optional(),
    customerId: z.string().guid().optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  }),
};

export const paymentIdParamSchema = { params: z.object({ id: z.string().guid() }) };
export const paymentTransactionIdParamSchema = { params: z.object({ transactionId: z.string().guid() }) };

export const billTaxChoiceSchema = z
  .object({
    treatment: z.enum(['INCLUSIVE', 'EXCLUSIVE', 'NONE']).optional(),
    ratePercent: z.number().positive().max(100).optional(),
    supplyType: z.enum(['INTRA', 'INTER']).optional(),
  })
  .strict();

export const createPaymentSchema = {
  body: z.object({
    customerId: z.string().guid(),
    serviceRequestId: z.string().guid().optional(),
    amcId: z.string().guid().optional(),
    /** With GST added (EXCLUSIVE) this is the amount before GST; otherwise what the customer pays. */
    totalAmountDue: z.coerce.number().positive(),
    /** S11c: GST for this bill. Anything left out comes from the GST settings. */
    tax: billTaxChoiceSchema.optional(),
  }).refine((value) => !(value.serviceRequestId && value.amcId), 'Choose one linked service request or AMC contract'),
};

const gstDefaultSchema = z.object({
  treatment: z.enum(['INCLUSIVE', 'EXCLUSIVE', 'NONE']),
  ratePercent: z.number().min(0).max(100),
});

export const updateGstSettingsSchema = {
  body: z.object({
    homeStateCode: z.string().trim().regex(/^\d{2}$/),
    allowedRates: z.array(z.number().positive().max(100)).min(1).max(10),
    defaults: z.object({ SERVICE: gstDefaultSchema, AMC: gstDefaultSchema, OTHER: gstDefaultSchema }),
  }),
};

export const createPaymentTransactionSchema = {
  params: z.object({ id: z.string().guid() }),
  body: z.object({
    paymentMethod: z.enum(['CASH', 'ONLINE']),
    amount: z.coerce.number().positive().transform(roundMoney),
    externalPaymentReference: z.string().trim().min(2).max(150).optional(),
    notes: z.string().trim().max(500).optional(),
  }).refine((value) => value.paymentMethod !== 'ONLINE' || Boolean(value.externalPaymentReference),
    'External payment reference is required for online records'),
};

export const createPaymentReversalSchema = {
  params: z.object({ transactionId: z.string().guid() }),
  body: z.object({
    amount: z.coerce.number().positive().transform(roundMoney),
    reason: z.string().trim().min(3).max(500),
  }),
};

export const sendPaymentInvoiceSchema = {
  params: z.object({ id: z.string().guid() }),
  body: z.object({
    recipientEmail: z.string().trim().email('Valid recipient email address is required'),
  }),
};
