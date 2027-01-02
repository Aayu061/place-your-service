/**
 * The GST to print on a bill, read from what was stored on the bill when it was made.
 * Same rules as the server (server/src/domain/gst.ts taxFromSnapshot), so the printed invoice and the
 * emailed invoice always agree. Never guess the rate from a plan's name.
 */
export interface BillTaxView {
  treatment: 'INCLUSIVE' | 'EXCLUSIVE' | 'NONE';
  ratePercent: number;
  /** INTER = another state: one IGST amount. INTRA = CGST + SGST. Null = no GST on the bill. */
  supplyType: 'INTRA' | 'INTER' | null;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
}

export interface BillTaxSource {
  total_amount_due: number | string;
  tax_treatment?: string | null;
  gst_rate_percent?: number | string | null;
  supply_type?: string | null;
  taxable_value?: number | string | null;
  cgst_amount?: number | string | null;
  sgst_amount?: number | string | null;
  igst_amount?: number | string | null;
}

/** 18% included, same state: how bills without stored GST have always been shown. */
export function standardTax(total: number): BillTaxView {
  const totalPaise = Math.round(total * 100);
  const taxablePaise = Math.round((totalPaise * 100) / 118);
  const gstPaise = totalPaise - taxablePaise;
  const cgstPaise = Math.round(gstPaise / 2);
  return {
    treatment: 'INCLUSIVE',
    ratePercent: 18,
    supplyType: 'INTRA',
    taxable: taxablePaise / 100,
    cgst: cgstPaise / 100,
    sgst: (gstPaise - cgstPaise) / 100,
    igst: 0,
    total: totalPaise / 100,
  };
}

export function billTaxFromRecord(bill: BillTaxSource): BillTaxView {
  const total = Number(bill.total_amount_due || 0);
  const treatment = bill.tax_treatment;
  if (treatment !== 'INCLUSIVE' && treatment !== 'EXCLUSIVE' && treatment !== 'NONE') return standardTax(total);
  const none = treatment === 'NONE';
  return {
    treatment,
    ratePercent: none ? 0 : Number(bill.gst_rate_percent || 0),
    supplyType: none ? null : bill.supply_type === 'INTER' ? 'INTER' : 'INTRA',
    taxable: Number(bill.taxable_value || 0),
    cgst: Number(bill.cgst_amount || 0),
    sgst: Number(bill.sgst_amount || 0),
    igst: Number(bill.igst_amount || 0),
    total,
  };
}

/**
 * The GST for a printed AMC quotation: the contract's own bill. If the contract amount was changed after
 * the bill was made, the bill no longer describes it, so the standard 18% included is shown instead.
 */
export function amcQuotationTax(totalAmount: number, billTax?: BillTaxView | null): BillTaxView {
  const same = (a: number, b: number) => Math.abs(a - b) < 0.01;
  if (billTax && (same(billTax.total, totalAmount) || (billTax.treatment === 'EXCLUSIVE' && same(billTax.taxable, totalAmount)))) return billTax;
  return standardTax(totalAmount);
}
