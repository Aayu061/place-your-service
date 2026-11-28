/**
 * GST on bills (stage S11c).
 *
 * A bill's tax is worked out ONCE, when the bill is created, and stored on the bill (the "snapshot").
 * Every invoice view (dashboard, email, customer account) reads that snapshot, so part-payments,
 * later setting changes or a customer moving state never change an invoice that was already issued.
 *
 * - INCLUSIVE: the amount entered is what the customer pays; taxable value = amount / (1 + rate).
 * - EXCLUSIVE: the amount entered is the taxable value; GST is added on top.
 * - NONE:      no GST on this bill; invoices show no tax split. Only for cases where an exemption or
 *              nil rate has been verified; never just because a rate was missing.
 * - INTRA-state supply: CGST + SGST (half each). INTER-state: IGST.
 *
 * Rates (owner decision, 28 Nov 2026; to be confirmed by the accountant): the default allowed list is
 * 5% / 18% / 40% (the current GST slabs). The rate on a bill must follow the SAC/HSN of what is sold:
 * AC maintenance, repair and AMC services (SAC 9987) default to 18%; spare parts sold separately use
 * their own HSN rate. Admins can change the list and the defaults in Settings, GST on bills.
 *
 * Bills made before S11c have no snapshot. They are shown as 18% inclusive, intra-state (what the
 * invoice email always said: "Includes 18% GST"), and flagged `legacy`.
 *
 * All arithmetic is in whole paise so the parts always add up to the total.
 */
import { STATE_CODES } from '../utils/gstinDecoder.js';

export const TAX_TREATMENTS = ['INCLUSIVE', 'EXCLUSIVE', 'NONE'] as const;
export type TaxTreatment = (typeof TAX_TREATMENTS)[number];
export const SUPPLY_TYPES = ['INTRA', 'INTER'] as const;
export type SupplyType = (typeof SUPPLY_TYPES)[number];
export const BILL_KINDS = ['SERVICE', 'AMC', 'OTHER'] as const;
export type BillKind = (typeof BILL_KINDS)[number];

export interface GstDefault {
  treatment: TaxTreatment;
  /** 0 when the treatment is NONE. */
  ratePercent: number;
}

export interface GstSettings {
  /** Two-digit GST state code of the business (27 = Maharashtra, from the GSTIN). */
  homeStateCode: string;
  /** Rates staff may choose on a GST bill. */
  allowedRates: number[];
  defaults: Record<BillKind, GstDefault>;
}

export const DEFAULT_GST_SETTINGS: GstSettings = Object.freeze({
  homeStateCode: '27',
  allowedRates: [5, 18, 40],
  defaults: {
    SERVICE: { treatment: 'INCLUSIVE', ratePercent: 18 },
    AMC: { treatment: 'INCLUSIVE', ratePercent: 18 },
    OTHER: { treatment: 'INCLUSIVE', ratePercent: 18 },
  },
}) as GstSettings;

export interface BillTax {
  treatment: TaxTreatment;
  ratePercent: number;
  supplyType: SupplyType | null;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
}

export class GstInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GstInputError';
  }
}

const toPaise = (rupees: number) => Math.round(rupees * 100);
const toRupees = (paise: number) => paise / 100;

function assertAmount(amount: unknown): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    throw new GstInputError('The bill amount must be more than zero.');
  }
  if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
    throw new GstInputError('The bill amount can have at most 2 decimal places.');
  }
  return amount;
}

/** Splits a tax amount (in paise) into CGST/SGST halves or IGST. */
function splitTax(taxPaise: number, supplyType: SupplyType) {
  if (supplyType === 'INTER') return { cgst: 0, sgst: 0, igst: taxPaise };
  const cgst = Math.round(taxPaise / 2);
  return { cgst, sgst: taxPaise - cgst, igst: 0 };
}

export interface BillTaxInput {
  /** INCLUSIVE / NONE: the amount the customer pays. EXCLUSIVE: the taxable value before GST. */
  amount: number;
  treatment: TaxTreatment;
  ratePercent?: number | null;
  supplyType?: SupplyType | null;
}

export function computeBillTax(input: BillTaxInput, settings: GstSettings): BillTax {
  const amount = assertAmount(input.amount);
  if (!TAX_TREATMENTS.includes(input.treatment)) throw new GstInputError('Choose GST included, GST added, or no GST.');

  if (input.treatment === 'NONE') {
    return { treatment: 'NONE', ratePercent: 0, supplyType: null, taxable: amount, cgst: 0, sgst: 0, igst: 0, total: amount };
  }

  const rate = input.ratePercent;
  if (typeof rate !== 'number' || !settings.allowedRates.includes(rate)) {
    throw new GstInputError(`Choose a GST rate from the allowed list (${settings.allowedRates.join('%, ')}%).`);
  }
  const supplyType = input.supplyType;
  if (!supplyType || !SUPPLY_TYPES.includes(supplyType)) {
    throw new GstInputError('Choose whether the supply is within the state (CGST + SGST) or to another state (IGST).');
  }

  const amountPaise = toPaise(amount);
  let taxablePaise: number;
  let totalPaise: number;
  if (input.treatment === 'INCLUSIVE') {
    totalPaise = amountPaise;
    taxablePaise = Math.round((amountPaise * 100) / (100 + rate));
  } else {
    taxablePaise = amountPaise;
    totalPaise = taxablePaise + Math.round((taxablePaise * rate) / 100);
  }
  const parts = splitTax(totalPaise - taxablePaise, supplyType);
  return {
    treatment: input.treatment,
    ratePercent: rate,
    supplyType,
    taxable: toRupees(taxablePaise),
    cgst: toRupees(parts.cgst),
    sgst: toRupees(parts.sgst),
    igst: toRupees(parts.igst),
    total: toRupees(totalPaise),
  };
}

/** Short state codes people type in addresses, mapped to GST state codes. */
const STATE_ABBREVIATIONS: Record<string, string> = {
  MH: '27', GJ: '24', KA: '29', GA: '30', DL: '07', MP: '23', TN: '33', TS: '36', TG: '36', AP: '37', KL: '32', RJ: '08',
  UP: '09', WB: '19', HR: '06', PB: '03', BR: '10', OD: '21', OR: '21', CG: '22', JH: '20', UK: '05', HP: '02', JK: '01',
  CH: '04', AS: '18', DN: '26', DD: '25', PY: '34', LA: '38',
};

/** The GST state code for what a customer record says, or null when it is not a recognised state. */
export function stateCodeOf(state: string | null | undefined): string | null {
  const v = (state ?? '').trim();
  if (!v) return null;
  if (/^\d{1,2}$/.test(v)) {
    const code = v.padStart(2, '0');
    return STATE_CODES[code] ? code : null;
  }
  const upper = v.toUpperCase();
  if (STATE_ABBREVIATIONS[upper]) return STATE_ABBREVIATIONS[upper];
  const lower = v.toLowerCase();
  for (const [code, name] of Object.entries(STATE_CODES)) {
    if (name.toLowerCase() === lower) return code;
  }
  return null;
}

/**
 * CGST + SGST when the customer is in the business's state, IGST when they are in another one.
 * An empty or unrecognised state counts as the business's own state (almost every customer is local);
 * staff can change it on the bill.
 */
export function supplyTypeFor(customerState: string | null | undefined, homeStateCode: string): SupplyType {
  const code = stateCodeOf(customerState);
  return code && code !== homeStateCode ? 'INTER' : 'INTRA';
}

/** What a bill made before S11c is shown as: 18% included, within the state. */
export function legacyBillTax(total: number): BillTax {
  const totalPaise = toPaise(total);
  const taxablePaise = Math.round((totalPaise * 100) / 118);
  const parts = splitTax(totalPaise - taxablePaise, 'INTRA');
  return {
    treatment: 'INCLUSIVE',
    ratePercent: 18,
    supplyType: 'INTRA',
    taxable: toRupees(taxablePaise),
    cgst: toRupees(parts.cgst),
    sgst: toRupees(parts.sgst),
    igst: toRupees(parts.igst),
    total: toRupees(totalPaise),
  };
}

type Row = Record<string, unknown>;
const n = (v: unknown) => (v === null || v === undefined || v === '' ? 0 : Number(v));

/** The invoice's tax, read from the bill row. Never uses the amount paid. */
export function taxFromSnapshot(bill: Row): BillTax & { legacy: boolean } {
  const treatment = bill.tax_treatment as TaxTreatment | null | undefined;
  if (!treatment || !TAX_TREATMENTS.includes(treatment)) return { ...legacyBillTax(n(bill.total_amount_due)), legacy: true };
  const supply = bill.supply_type as SupplyType | null | undefined;
  return {
    treatment,
    ratePercent: treatment === 'NONE' ? 0 : n(bill.gst_rate_percent),
    supplyType: treatment === 'NONE' ? null : supply && SUPPLY_TYPES.includes(supply) ? supply : 'INTRA',
    taxable: n(bill.taxable_value),
    cgst: n(bill.cgst_amount),
    sgst: n(bill.sgst_amount),
    igst: n(bill.igst_amount),
    total: n(bill.total_amount_due),
    legacy: false,
  };
}

/** Checks settings sent by an admin; returns a clean copy or throws GstInputError. */
export function validateGstSettings(raw: unknown): GstSettings {
  const s = (raw ?? {}) as Partial<GstSettings>;
  const home = typeof s.homeStateCode === 'string' ? s.homeStateCode.trim() : '';
  if (!/^\d{2}$/.test(home) || !STATE_CODES[home]) throw new GstInputError('The business state code must be a 2-digit GST state code.');

  const rates = Array.isArray(s.allowedRates) ? s.allowedRates : [];
  if (rates.length === 0 || rates.length > 10) throw new GstInputError('Give between 1 and 10 allowed GST rates.');
  for (const r of rates) {
    if (typeof r !== 'number' || !Number.isFinite(r) || r <= 0 || r > 100 || Math.round(r * 100) !== r * 100) {
      throw new GstInputError('Each GST rate must be a percentage above 0 and at most 100, with up to 2 decimals.');
    }
  }
  const allowedRates = [...new Set(rates)].sort((a, b) => a - b);

  const defaults = {} as Record<BillKind, GstDefault>;
  const rawDefaults = (s.defaults ?? {}) as Partial<Record<BillKind, Partial<GstDefault>>>;
  for (const kind of BILL_KINDS) {
    const d = rawDefaults[kind] ?? {};
    const treatment = d.treatment as TaxTreatment;
    if (!TAX_TREATMENTS.includes(treatment)) throw new GstInputError(`Choose how GST works for ${kind.toLowerCase()} bills.`);
    if (treatment === 'NONE') {
      defaults[kind] = { treatment, ratePercent: 0 };
      continue;
    }
    if (typeof d.ratePercent !== 'number' || !allowedRates.includes(d.ratePercent)) {
      throw new GstInputError(`The default GST rate for ${kind.toLowerCase()} bills must be one of the allowed rates.`);
    }
    defaults[kind] = { treatment, ratePercent: d.ratePercent };
  }
  return { homeStateCode: home, allowedRates, defaults };
}
