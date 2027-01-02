import { describe, it, expect } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import jsQR from 'jsqr';
import { UpiQrCode } from '@/components/common/UpiQrCode';
import { buildUpiPaymentUri } from '@/config/companyPaymentDetails';
import { PaymentInvoiceModal } from '@/components/payments/PaymentInvoiceModal';
import { AmcQuotationPrintModal, type AmcContractForPrint } from '@/components/amc/AmcQuotationPrintModal';
import { ToastProvider } from '@/components/ui/Toast';
import type { PaymentRecord } from '@/services/operationsApi';

/** Paints the drawn code dot by dot and reads it back, as a phone would. */
function scan(html: string): string | null {
  const svg = html.match(/<svg[^>]*data-upi-qr[^>]*viewBox="0 0 (\d+) \1"[^>]*>[\s\S]*?<path[^>]* d="([^"]+)"/);
  if (!svg) return null;
  const side = Number(svg[1]);
  const scale = 4;
  const px = new Uint8ClampedArray((side * scale) ** 2 * 4).fill(255);
  for (const [, x, y, w] of svg[2].matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    for (let dy = 0; dy < scale; dy++) {
      for (let dx = 0; dx < Number(w) * scale; dx++) {
        const i = ((Number(y) * scale + dy) * side * scale + Number(x) * scale + dx) * 4;
        px[i] = px[i + 1] = px[i + 2] = 0;
      }
    }
  }
  return jsQR(px, side * scale, side * scale)?.data ?? null;
}

describe('UPI payment code', () => {
  it('the pay link has no plus signs for spaces and keeps the UPI ID readable', () => {
    expect(buildUpiPaymentUri(1180, 'Invoice PAY-2027-1')).toBe(
      'upi://pay?pa=7977805245-1@okbizaxis&pn=Extreme%20Sales%20and%20Services&am=1180.00&cu=INR&tn=Invoice%20PAY-2027-1'
    );
    expect(buildUpiPaymentUri(0)).not.toContain('am=');
  });

  it('is drawn at once, as lines, and reads back with the amount', () => {
    const html = renderToStaticMarkup(<UpiQrCode amount={8493.64} note="Invoice PAY-2027-1F4FE410" size={120} />);
    expect(html).not.toContain('<img');
    expect(html).toContain('₹8,493.64');
    expect(scan(html)).toBe(buildUpiPaymentUri(8493.64, 'Invoice PAY-2027-1F4FE410'));
  });
});

const bill = (over: Partial<PaymentRecord>) =>
  ({
    id: 'p1', payment_number: 'PAY-2027-1F4FE410', status: 'PARTIALLY_PAID', total_amount_due: 1180, total_amount_paid: 500,
    created_at: '2027-01-02T00:00:00Z', customers: { name: 'Test', phone: '9000000000' }, ...over,
  }) as unknown as PaymentRecord;

const invoice = (over: Partial<PaymentRecord>) => renderModal(<PaymentInvoiceModal isOpen onClose={() => {}} payment={bill(over)} />);

function renderModal(node: React.ReactElement): string {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<ToastProvider>{node}</ToastProvider>));
  const html = document.body.innerHTML;
  act(() => root.unmount());
  document.body.innerHTML = '';
  return html;
}

const contract: AmcContractForPrint = {
  id: 'k1', contractNumber: 'AMC-2027-0001', startDate: '2027-01-01', endDate: '2027-12-31', totalVisits: 4, totalAmount: 3540, status: 'DRAFT',
};
const quotation = (over: Partial<AmcContractForPrint>) =>
  renderModal(<AmcQuotationPrintModal isOpen onClose={() => {}} contract={{ ...contract, ...over }} />);

describe('payment code on printed documents', () => {
  it('bill: pays the balance, with the bill number', () => {
    expect(scan(invoice({}))).toBe(buildUpiPaymentUri(680, 'Invoice PAY-2027-1F4FE410'));
  });

  it('bill paid in full: no code', () => {
    const html = invoice({ status: 'PAID', total_amount_paid: 1180 });
    expect(scan(html)).toBeNull();
    expect(html).toContain('Nothing left to pay');
  });

  it('AMC quotation: the full amount, or what is still due, or no code when paid', () => {
    expect(scan(quotation({}))).toBe(buildUpiPaymentUri(3540, 'Quotation AMC-2027-0001'));
    expect(scan(quotation({ paymentBalanceDue: 1540 }))).toBe(buildUpiPaymentUri(1540, 'Quotation AMC-2027-0001'));
    expect(scan(quotation({ paymentBalanceDue: 0 }))).toBeNull();
  });
});
