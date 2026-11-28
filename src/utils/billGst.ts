/**
 * S11c: GST on bills, dashboard side. The server works out and stores the real figures
 * (server/src/domain/gst.ts); this copy of the same arithmetic only shows staff a preview while they
 * fill in the form. Keep the two in step (tests/billGst.test.ts checks the same examples).
 */
export type TaxTreatment = 'INCLUSIVE' | 'EXCLUSIVE' | 'NONE';
export type SupplyType = 'INTRA' | 'INTER';
export type BillKind = 'SERVICE' | 'AMC' | 'OTHER';

export interface GstSettings {
  homeStateCode: string;
  allowedRates: number[];
  defaults: Record<BillKind, { treatment: TaxTreatment; ratePercent: number }>;
}

export const TREATMENT_LABELS: Record<TaxTreatment, string> = {
  INCLUSIVE: 'GST included in the amount',
  EXCLUSIVE: 'GST added on top of the amount',
  NONE: 'No GST (only for a verified exemption or nil rate)',
};

export const SUPPLY_LABELS: Record<SupplyType, string> = {
  INTRA: 'Within the state (CGST + SGST)',
  INTER: 'To another state (IGST)',
};

export const BILL_KIND_LABELS: Record<BillKind, string> = {
  SERVICE: 'Service bills',
  AMC: 'AMC bills',
  OTHER: 'Other bills',
};

/** What staff chose for one bill. supplyType AUTO = from the customer's state (the server decides). */
export interface BillGstValue {
  treatment: TaxTreatment;
  ratePercent: number;
  supplyType: SupplyType | 'AUTO';
}

/** The choice the API expects (supplyType left out when AUTO). */
export function billGstPayload(v: BillGstValue): Record<string, unknown> {
  if (v.treatment === 'NONE') return { treatment: 'NONE' };
  return { treatment: v.treatment, ratePercent: v.ratePercent, ...(v.supplyType === 'AUTO' ? {} : { supplyType: v.supplyType }) };
}

/** "5, 12, 18, 28" -> [5, 12, 18, 28], or null when any entry is not a rate above 0 and at most 100. */
export function parseRates(text: string): number[] | null {
  const parts = text.split(/[,\s]+/).filter(Boolean);
  if (!parts.length || parts.length > 10) return null;
  const rates = parts.map(Number);
  if (rates.some((r) => !Number.isFinite(r) || r <= 0 || r > 100)) return null;
  return [...new Set(rates)].sort((a, b) => a - b);
}

export interface GstPreview {
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
}

/** The split staff will see on the invoice, or null while the amount is not a valid number. */
export function previewBillGst(amount: number, treatment: TaxTreatment, ratePercent: number, supplyType: SupplyType): GstPreview | null {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const paise = Math.round(amount * 100);
  if (treatment === 'NONE') return { taxable: paise / 100, cgst: 0, sgst: 0, igst: 0, total: paise / 100 };
  const taxable = treatment === 'INCLUSIVE' ? Math.round((paise * 100) / (100 + ratePercent)) : paise;
  const total = treatment === 'INCLUSIVE' ? paise : taxable + Math.round((taxable * ratePercent) / 100);
  const tax = total - taxable;
  if (supplyType === 'INTER') return { taxable: taxable / 100, cgst: 0, sgst: 0, igst: tax / 100, total: total / 100 };
  const cgst = Math.round(tax / 2);
  return { taxable: taxable / 100, cgst: cgst / 100, sgst: (tax - cgst) / 100, igst: 0, total: total / 100 };
}
