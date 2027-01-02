import type { CSSProperties } from 'react';
import type { BillTaxView } from '@/domain/billTax';

const inr = (v: number) => `₹${v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const head: CSSProperties = { padding: '8px 10px', color: '#475569', textAlign: 'right' };
const cell: CSSProperties = { padding: '10px', color: '#64748b', textAlign: 'right' };

/** The two GST columns of a printed invoice: CGST + SGST, one IGST column, or "No GST". */
export function InvoiceGstHeadCells({ tax }: { tax: BillTaxView }) {
  if (tax.supplyType === null) return <th colSpan={2} style={head}>GST</th>;
  if (tax.supplyType === 'INTER') return <th colSpan={2} style={head}>IGST ({tax.ratePercent}%)</th>;
  return (
    <>
      <th style={head}>CGST ({tax.ratePercent / 2}%)</th>
      <th style={head}>SGST ({tax.ratePercent / 2}%)</th>
    </>
  );
}

export function InvoiceGstAmountCells({ tax }: { tax: BillTaxView }) {
  if (tax.supplyType === null) return <td colSpan={2} style={cell}>No GST</td>;
  if (tax.supplyType === 'INTER') return <td colSpan={2} style={cell}>{inr(tax.igst)}</td>;
  return (
    <>
      <td style={cell}>{inr(tax.cgst)}</td>
      <td style={cell}>{inr(tax.sgst)}</td>
    </>
  );
}
