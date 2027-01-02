import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { amcQuotationTax, billTaxFromRecord, standardTax } from '@/domain/billTax';
import { InvoiceGstAmountCells, InvoiceGstHeadCells } from '@/components/payments/InvoiceGstCells';

const row = (tax: ReturnType<typeof billTaxFromRecord>) =>
  renderToStaticMarkup(
    <table>
      <thead><tr><InvoiceGstHeadCells tax={tax} /></tr></thead>
      <tbody><tr><InvoiceGstAmountCells tax={tax} /></tr></tbody>
    </table>
  ).replace(/<[^>]+>/g, '|');

describe('GST printed on a bill', () => {
  it('18% included: CGST and SGST as stored', () => {
    const tax = billTaxFromRecord({ total_amount_due: '1180.00', tax_treatment: 'INCLUSIVE', gst_rate_percent: 18, supply_type: 'INTRA', taxable_value: 1000, cgst_amount: 90, sgst_amount: 90, igst_amount: 0 });
    expect(tax.taxable).toBe(1000);
    const html = row(tax);
    expect(html).toContain('CGST (9%)');
    expect(html).toContain('SGST (9%)');
    expect(html).toContain('₹90.00');
  });

  it('another state: one IGST column', () => {
    const html = row(billTaxFromRecord({ total_amount_due: 1180, tax_treatment: 'EXCLUSIVE', gst_rate_percent: 18, supply_type: 'INTER', taxable_value: 1000, cgst_amount: 0, sgst_amount: 0, igst_amount: 180 }));
    expect(html).toContain('IGST (18%)');
    expect(html).toContain('₹180.00');
    expect(html).not.toMatch(/CGST|SGST/);
  });

  it('a bill without GST says so', () => {
    const tax = billTaxFromRecord({ total_amount_due: 750, tax_treatment: 'NONE', gst_rate_percent: null, supply_type: null, taxable_value: 750 });
    expect(tax.taxable).toBe(750);
    expect(row(tax)).toContain('No GST');
    expect(row(tax)).not.toMatch(/CGST|SGST|IGST/);
  });

  it('a bill from before GST was stored is shown as 18% included', () => {
    expect(billTaxFromRecord({ total_amount_due: 1180 })).toMatchObject({ treatment: 'INCLUSIVE', ratePercent: 18, taxable: 1000, cgst: 90, sgst: 90 });
    const odd = standardTax(999.99);
    expect(Math.round((odd.taxable + odd.cgst + odd.sgst) * 100)).toBe(99999);
  });
});

describe('GST printed on an AMC quotation', () => {
  it('uses the GST of the contract bill', () => {
    const bill = billTaxFromRecord({ total_amount_due: 3540, tax_treatment: 'EXCLUSIVE', gst_rate_percent: 18, supply_type: 'INTRA', taxable_value: 3000, cgst_amount: 270, sgst_amount: 270 });
    expect(amcQuotationTax(3000, bill).total).toBe(3540);
    expect(amcQuotationTax(3540, bill)).toBe(bill);
  });

  it('no bill, or the amount was changed afterwards: 18% included, whatever the plan is called', () => {
    expect(amcQuotationTax(1180, null)).toMatchObject({ ratePercent: 18, taxable: 1000 });
    expect(amcQuotationTax(1180, standardTax(2000))).toMatchObject({ ratePercent: 18, taxable: 1000, total: 1180 });
  });
});
