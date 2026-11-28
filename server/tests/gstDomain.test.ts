import { describe, it, expect } from 'vitest';
import {
  computeBillTax,
  supplyTypeFor,
  legacyBillTax,
  taxFromSnapshot,
  validateGstSettings,
  DEFAULT_GST_SETTINGS,
  GstInputError,
} from '../src/domain/gst.js';

const S = DEFAULT_GST_SETTINGS;
/** Admins can allow other rates; the arithmetic must hold for any of them. */
const WIDE = { ...S, allowedRates: [5, 12, 18, 28, 40] };

describe('computeBillTax: GST-inclusive prices (the amount entered is what the customer pays)', () => {
  it('18% intra-state: total stays, taxable = total / 1.18, CGST and SGST are equal halves', () => {
    const t = computeBillTax({ amount: 1180, treatment: 'INCLUSIVE', ratePercent: 18, supplyType: 'INTRA' }, S);
    expect(t).toEqual({ treatment: 'INCLUSIVE', ratePercent: 18, supplyType: 'INTRA', taxable: 1000, cgst: 90, sgst: 90, igst: 0, total: 1180 });
  });

  it('rounds to paise and the parts always add up to the total', () => {
    for (const amount of [999, 1, 4499, 5499.99, 123.45, 100000]) {
      for (const rate of [5, 12, 18, 28, 40]) {
        const t = computeBillTax({ amount, treatment: 'INCLUSIVE', ratePercent: rate, supplyType: 'INTRA' }, WIDE);
        expect(t.total).toBe(amount);
        expect(Math.round((t.taxable + t.cgst + t.sgst + t.igst) * 100)).toBe(Math.round(amount * 100));
        // An odd number of paise of tax splits as e.g. 90.01 + 90.00: at most 1 paisa apart.
        expect(Math.abs(Math.round(t.cgst * 100) - Math.round(t.sgst * 100))).toBeLessThanOrEqual(1);
      }
    }
  });

  it('inter-state uses IGST only', () => {
    const t = computeBillTax({ amount: 1180, treatment: 'INCLUSIVE', ratePercent: 18, supplyType: 'INTER' }, WIDE);
    expect(t).toMatchObject({ taxable: 1000, cgst: 0, sgst: 0, igst: 180, total: 1180 });
  });

  it('a different configured rate (12%)', () => {
    const t = computeBillTax({ amount: 1120, treatment: 'INCLUSIVE', ratePercent: 12, supplyType: 'INTRA' }, WIDE);
    expect(t).toMatchObject({ taxable: 1000, cgst: 60, sgst: 60, total: 1120 });
  });
});

describe('computeBillTax: GST-exclusive prices (GST is added on top of the amount entered)', () => {
  it('18% on 1000 gives a 1180 bill', () => {
    const t = computeBillTax({ amount: 1000, treatment: 'EXCLUSIVE', ratePercent: 18, supplyType: 'INTRA' }, WIDE);
    expect(t).toEqual({ treatment: 'EXCLUSIVE', ratePercent: 18, supplyType: 'INTRA', taxable: 1000, cgst: 90, sgst: 90, igst: 0, total: 1180 });
  });

  it('inter-state 28% on 4499.50', () => {
    const t = computeBillTax({ amount: 4499.5, treatment: 'EXCLUSIVE', ratePercent: 28, supplyType: 'INTER' }, WIDE);
    expect(t).toMatchObject({ taxable: 4499.5, cgst: 0, sgst: 0, igst: 1259.86, total: 5759.36 });
  });
});

describe('computeBillTax: bills without GST', () => {
  it('NONE: no tax at all and the total is the amount', () => {
    const t = computeBillTax({ amount: 750, treatment: 'NONE' }, S);
    expect(t).toEqual({ treatment: 'NONE', ratePercent: 0, supplyType: null, taxable: 750, cgst: 0, sgst: 0, igst: 0, total: 750 });
  });

  it('NONE ignores any rate or supply type sent with it', () => {
    const t = computeBillTax({ amount: 750, treatment: 'NONE', ratePercent: 18, supplyType: 'INTER' }, S);
    expect(t.ratePercent).toBe(0);
    expect(t.supplyType).toBeNull();
  });
});

describe('computeBillTax: validation', () => {
  it('only rates on the configured list are accepted', () => {
    expect(() => computeBillTax({ amount: 100, treatment: 'INCLUSIVE', ratePercent: 17, supplyType: 'INTRA' }, S)).toThrow(GstInputError);
    expect(() =>
      computeBillTax({ amount: 100, treatment: 'INCLUSIVE', ratePercent: 5, supplyType: 'INTRA' }, { ...S, allowedRates: [18] })
    ).toThrow(/rate/i);
  });

  it('the default list (5/18/40) refuses the old 12% and 28% slabs and accepts 40%', () => {
    for (const rate of [12, 28]) {
      expect(() => computeBillTax({ amount: 100, treatment: 'INCLUSIVE', ratePercent: rate, supplyType: 'INTRA' }, S)).toThrow(GstInputError);
    }
    expect(computeBillTax({ amount: 1400, treatment: 'INCLUSIVE', ratePercent: 40, supplyType: 'INTRA' }, S)).toMatchObject({ taxable: 1000, cgst: 200, sgst: 200 });
  });

  it('a GST bill needs a rate and a supply type; amounts must be positive with at most 2 decimals', () => {
    expect(() => computeBillTax({ amount: 100, treatment: 'INCLUSIVE', supplyType: 'INTRA' }, S)).toThrow(GstInputError);
    expect(() => computeBillTax({ amount: 100, treatment: 'INCLUSIVE', ratePercent: 18 }, S)).toThrow(GstInputError);
    expect(() => computeBillTax({ amount: 0, treatment: 'NONE' }, S)).toThrow(GstInputError);
    expect(() => computeBillTax({ amount: -5, treatment: 'NONE' }, S)).toThrow(GstInputError);
    expect(() => computeBillTax({ amount: 10.005, treatment: 'NONE' }, S)).toThrow(GstInputError);
    expect(() => computeBillTax({ amount: 100, treatment: 'SOMETHING' as never }, S)).toThrow(GstInputError);
  });
});

describe('supplyTypeFor: CGST/SGST inside the business state, IGST outside', () => {
  it('the business state (by name or GST code) and an unknown state are intra-state', () => {
    for (const state of ['Maharashtra', ' maharashtra ', 'MH', '27', null, undefined, '']) {
      expect(supplyTypeFor(state, '27')).toBe('INTRA');
    }
  });
  it('another state is inter-state', () => {
    for (const state of ['Gujarat', 'Karnataka', '24', 'goa']) {
      expect(supplyTypeFor(state, '27')).toBe('INTER');
    }
  });
  it('a state name that is not recognised stays intra-state (staff can override on the bill)', () => {
    expect(supplyTypeFor('Mumbai Suburban', '27')).toBe('INTRA');
  });
});

describe('the stored snapshot is the invoice: part-payments never change it', () => {
  const stored = {
    tax_treatment: 'INCLUSIVE',
    gst_rate_percent: 18,
    supply_type: 'INTRA',
    taxable_value: 1000,
    cgst_amount: 90,
    sgst_amount: 90,
    igst_amount: 0,
    total_amount_due: 1180,
  };

  it('the breakdown is read from the bill, whatever has been paid', () => {
    const before = taxFromSnapshot({ ...stored, total_amount_paid: 0 });
    const part = taxFromSnapshot({ ...stored, total_amount_paid: 500 });
    const full = taxFromSnapshot({ ...stored, total_amount_paid: 1180 });
    expect(part).toEqual(before);
    expect(full).toEqual(before);
    expect(before).toEqual({ treatment: 'INCLUSIVE', ratePercent: 18, supplyType: 'INTRA', taxable: 1000, cgst: 90, sgst: 90, igst: 0, total: 1180, legacy: false });
  });

  it('a NONE bill has no split', () => {
    expect(taxFromSnapshot({ ...stored, tax_treatment: 'NONE', gst_rate_percent: 0, supply_type: null, taxable_value: 1180, cgst_amount: 0, sgst_amount: 0 })).toMatchObject({
      treatment: 'NONE',
      taxable: 1180,
      cgst: 0,
      sgst: 0,
      igst: 0,
    });
  });

  it('a bill made before GST was stored (no treatment) is shown as 18% inclusive, intra-state, and flagged legacy', () => {
    const t = taxFromSnapshot({ total_amount_due: 1180, tax_treatment: null });
    expect(t).toEqual({ ...legacyBillTax(1180), legacy: true });
    expect(t).toMatchObject({ treatment: 'INCLUSIVE', ratePercent: 18, supplyType: 'INTRA', taxable: 1000, cgst: 90, sgst: 90, total: 1180 });
  });
});

describe('validateGstSettings', () => {
  it('accepts the defaults', () => {
    expect(validateGstSettings(DEFAULT_GST_SETTINGS)).toEqual(DEFAULT_GST_SETTINGS);
  });
  it('defaults are 18% inclusive for every bill type, rates 5/18/40 (owner decision), Maharashtra', () => {
    expect(S.homeStateCode).toBe('27');
    expect(S.allowedRates).toEqual([5, 18, 40]);
    for (const k of ['SERVICE', 'AMC', 'OTHER'] as const) expect(S.defaults[k]).toEqual({ treatment: 'INCLUSIVE', ratePercent: 18 });
  });
  it('rejects a default rate that is not allowed, an unknown treatment, a bad state code and odd rates', () => {
    expect(() => validateGstSettings({ ...S, defaults: { ...S.defaults, AMC: { treatment: 'INCLUSIVE', ratePercent: 7 } } })).toThrow(GstInputError);
    expect(() => validateGstSettings({ ...S, defaults: { ...S.defaults, AMC: { treatment: 'X', ratePercent: 18 } } })).toThrow(GstInputError);
    expect(() => validateGstSettings({ ...S, homeStateCode: '99x' })).toThrow(GstInputError);
    expect(() => validateGstSettings({ ...S, allowedRates: [] })).toThrow(GstInputError);
    expect(() => validateGstSettings({ ...S, allowedRates: [18, 150] })).toThrow(GstInputError);
  });
  it('a NONE default needs no rate', () => {
    const v = validateGstSettings({ ...S, defaults: { ...S.defaults, OTHER: { treatment: 'NONE', ratePercent: 0 } } });
    expect(v.defaults.OTHER).toEqual({ treatment: 'NONE', ratePercent: 0 });
  });
});
