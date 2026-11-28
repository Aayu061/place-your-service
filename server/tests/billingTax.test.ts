import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { billingTaxService, parseBillTaxChoice } from '../src/services/billingTax.service.js';
import { buildPaymentInvoiceTemplate, invoiceTaxLines, invoiceTotalNote } from '../src/services/email/emailTemplates.service.js';
import { DEFAULT_GST_SETTINGS, computeBillTax, legacyBillTax } from '../src/domain/gst.js';
import { BadRequestError } from '../src/utils/errors.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/** A tiny Supabase stand-in: billing_settings and customers rows, plus a recorded rpc call. */
function fakeDb(opts: { settings?: unknown; customerState?: string | null; rpcError?: unknown } = {}) {
  const calls: { rpc: Array<{ fn: string; args: Record<string, unknown> }>; upserts: unknown[] } = { rpc: [], upserts: [] };
  const table = (name: string) => {
    const row = name === 'billing_settings' ? (opts.settings === undefined ? null : { gst: opts.settings }) : { state: opts.customerState ?? null };
    const chain = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: async () => ({ data: row, error: null }),
      upsert: async (v: unknown) => {
        calls.upserts.push(v);
        return { error: null };
      },
    };
    return chain;
  };
  const client = {
    from: vi.fn(table),
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.rpc.push({ fn, args });
      return opts.rpcError ? { data: null, error: opts.rpcError } : { data: 'new-payment-id', error: null };
    }),
  };
  vi.mocked(getSupabaseClient).mockReturnValue(client as never);
  return calls;
}

beforeEach(() => vi.mocked(getSupabaseClient).mockReset());

describe('billingTaxService.resolveTax', () => {
  it('uses the default for the bill type and the customer state (Maharashtra: CGST + SGST)', async () => {
    fakeDb({ settings: DEFAULT_GST_SETTINGS, customerState: 'Maharashtra' });
    const t = await billingTaxService.resolveTax({ kind: 'SERVICE', amount: 1180, customerId: 'c1' });
    expect(t).toMatchObject({ treatment: 'INCLUSIVE', ratePercent: 18, supplyType: 'INTRA', taxable: 1000, cgst: 90, sgst: 90, igst: 0 });
  });

  it('a customer in another state gets IGST', async () => {
    fakeDb({ settings: DEFAULT_GST_SETTINGS, customerState: 'Gujarat' });
    const t = await billingTaxService.resolveTax({ kind: 'SERVICE', amount: 1180, customerId: 'c1' });
    expect(t).toMatchObject({ supplyType: 'INTER', igst: 180, cgst: 0, sgst: 0 });
  });

  it('staff choice for the bill wins over the defaults', async () => {
    fakeDb({ settings: DEFAULT_GST_SETTINGS, customerState: 'Maharashtra' });
    const t = await billingTaxService.resolveTax({
      kind: 'OTHER',
      amount: 1000,
      customerId: 'c1',
      choice: { treatment: 'EXCLUSIVE', ratePercent: 12, supplyType: 'INTER' },
    });
    expect(t).toMatchObject({ treatment: 'EXCLUSIVE', ratePercent: 12, supplyType: 'INTER', taxable: 1000, igst: 120, total: 1120 });
  });

  it('a bill marked "no GST" has no split', async () => {
    fakeDb({ settings: DEFAULT_GST_SETTINGS });
    const t = await billingTaxService.resolveTax({ kind: 'SERVICE', amount: 500, customerId: 'c1', choice: { treatment: 'NONE' } });
    expect(t).toEqual({ treatment: 'NONE', ratePercent: 0, supplyType: null, taxable: 500, cgst: 0, sgst: 0, igst: 0, total: 500 });
  });

  it('a configured default (12% added for AMC) is used', async () => {
    fakeDb({ settings: { ...DEFAULT_GST_SETTINGS, defaults: { ...DEFAULT_GST_SETTINGS.defaults, AMC: { treatment: 'EXCLUSIVE', ratePercent: 12 } } } });
    const t = await billingTaxService.resolveTax({ kind: 'AMC', amount: 2000, customerId: 'c1' });
    expect(t).toMatchObject({ treatment: 'EXCLUSIVE', ratePercent: 12, taxable: 2000, total: 2240 });
  });

  it('AMC: the plan rate (28%) is used, GST included, because the contract price was worked out with it', async () => {
    fakeDb({ settings: DEFAULT_GST_SETTINGS, customerState: 'MH' });
    const t = await billingTaxService.resolveTax({ kind: 'AMC', amount: 5758.72, customerId: 'c1', amcPlanRatePercent: 28 });
    expect(t).toMatchObject({ treatment: 'INCLUSIVE', ratePercent: 28, total: 5758.72 });
    expect(t.taxable).toBe(4499);
  });

  it('AMC: a plan at 0% falls back to the AMC default (18% included), not "no GST"', async () => {
    fakeDb({ settings: DEFAULT_GST_SETTINGS });
    const t = await billingTaxService.resolveTax({ kind: 'AMC', amount: 1180, customerId: 'c1', amcPlanRatePercent: 0 });
    expect(t).toMatchObject({ treatment: 'INCLUSIVE', ratePercent: 18, taxable: 1000 });
  });

  it('AMC: a plan rate that is not on the allowed list falls back to the AMC default', async () => {
    fakeDb({ settings: DEFAULT_GST_SETTINGS });
    const t = await billingTaxService.resolveTax({ kind: 'AMC', amount: 1180, customerId: 'c1', amcPlanRatePercent: 7 });
    expect(t.ratePercent).toBe(18);
  });

  it('a rate that is not allowed is refused with a clear message', async () => {
    fakeDb({ settings: DEFAULT_GST_SETTINGS });
    await expect(
      billingTaxService.resolveTax({ kind: 'SERVICE', amount: 100, customerId: 'c1', choice: { ratePercent: 9 } })
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  it('settings that cannot be read fall back to the built-in defaults', async () => {
    fakeDb({ settings: { broken: true } });
    expect(await billingTaxService.getSettings()).toEqual(DEFAULT_GST_SETTINGS);
  });
});

describe('billingTaxService.saveSettings and createBillWithTax', () => {
  it('saves valid settings and refuses invalid ones', async () => {
    const calls = fakeDb();
    const saved = await billingTaxService.saveSettings({ ...DEFAULT_GST_SETTINGS, allowedRates: [18, 5] }, 'admin-1');
    expect(saved.allowedRates).toEqual([5, 18]);
    expect(calls.upserts).toHaveLength(1);
    await expect(billingTaxService.saveSettings({ ...DEFAULT_GST_SETTINGS, homeStateCode: 'MH' }, 'admin-1')).rejects.toBeInstanceOf(BadRequestError);
  });

  it('stores the bill through create_payment_record_with_tax with the whole snapshot', async () => {
    const calls = fakeDb();
    const tax = computeBillTax({ amount: 1180, treatment: 'INCLUSIVE', ratePercent: 18, supplyType: 'INTRA' }, DEFAULT_GST_SETTINGS);
    const res = await billingTaxService.createBillWithTax({ paymentNumber: 'PAY-1', customerId: 'c1', serviceRequestId: 'sr1', amcId: null, actorId: 'p1', tax });
    expect(res).toEqual({ data: 'new-payment-id', error: null });
    expect(calls.rpc).toEqual([
      {
        fn: 'create_payment_record_with_tax',
        args: { p_payment_number: 'PAY-1', p_customer_id: 'c1', p_service_request_id: 'sr1', p_amc_id: null, p_actor_profile_id: 'p1', p_tax: tax },
      },
    ]);
  });
});

describe('parseBillTaxChoice', () => {
  it('accepts a partial choice and refuses unknown values', () => {
    expect(parseBillTaxChoice(undefined)).toBeUndefined();
    expect(parseBillTaxChoice({ treatment: 'EXCLUSIVE' })).toEqual({ treatment: 'EXCLUSIVE' });
    expect(() => parseBillTaxChoice({ treatment: 'HALF' })).toThrow(BadRequestError);
    expect(() => parseBillTaxChoice({ supplyType: 'ABROAD' })).toThrow(BadRequestError);
  });
});

describe('invoice email tax lines', () => {
  const base = {
    paymentNumber: 'PAY-1',
    status: 'PENDING',
    createdAt: '2026-11-29T10:00:00Z',
    totalPaid: 0,
    customerName: 'A',
    customerCode: 'C1',
    customerPhone: '9',
    customerAddress: 'X',
    serviceInfo: 'Service',
    transactions: [],
  };

  it('intra-state: taxable value, CGST and SGST at half the rate each', () => {
    const tax = computeBillTax({ amount: 1180, treatment: 'INCLUSIVE', ratePercent: 18, supplyType: 'INTRA' }, DEFAULT_GST_SETTINGS);
    expect(invoiceTaxLines(tax)).toEqual([
      ['Taxable value', 1000],
      ['CGST @ 9%', 90],
      ['SGST @ 9%', 90],
    ]);
    const mail = buildPaymentInvoiceTemplate({ ...base, totalDue: 1180, balance: 1180, tax });
    expect(mail.text).toContain('CGST @ 9%: INR 90.00');
    expect(mail.text).toContain('(Includes 18% GST)');
    expect(mail.html).toContain('SGST @ 9%');
  });

  it('inter-state: IGST; GST added says so', () => {
    const tax = computeBillTax({ amount: 1000, treatment: 'EXCLUSIVE', ratePercent: 12, supplyType: 'INTER' }, DEFAULT_GST_SETTINGS);
    expect(invoiceTaxLines(tax)).toEqual([
      ['Taxable value', 1000],
      ['IGST @ 12%', 120],
    ]);
    expect(invoiceTotalNote(tax)).toBe('GST 12% added');
  });

  it('no GST: no tax lines at all and the total says "No GST"', () => {
    const tax = computeBillTax({ amount: 750, treatment: 'NONE' }, DEFAULT_GST_SETTINGS);
    expect(invoiceTaxLines(tax)).toEqual([]);
    const mail = buildPaymentInvoiceTemplate({ ...base, totalDue: 750, balance: 750, tax });
    expect(mail.text).toContain('(No GST)');
    expect(mail.text).not.toMatch(/CGST|SGST|IGST|18%/);
  });

  it('a bill made before S11c (no tax passed) is still shown as 18% included', () => {
    const mail = buildPaymentInvoiceTemplate({ ...base, totalDue: 1180, balance: 1180 });
    expect(mail.text).toContain('(Includes 18% GST)');
    expect(mail.text).toContain('CGST @ 9%: INR 90.00');
    expect(legacyBillTax(1180).taxable).toBe(1000);
  });
});
