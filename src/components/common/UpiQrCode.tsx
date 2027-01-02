import React, { useMemo } from 'react';
import QRCode from 'qrcode';
import { buildUpiPaymentUri, COMPANY_BANK_DETAILS } from '@/config/companyPaymentDetails';

export interface UpiQrCodeProps {
  amount?: number | null;
  note?: string;
  /** Side in px, white border included. On paper 96 px is 25 mm; do not go below that. */
  size?: number;
  className?: string;
  showScanText?: boolean;
  showDetails?: boolean;
}

/** White border every scanner needs around a code, in code squares. */
const QUIET = 4;

/** The code as one SVG path: sharp at any size, on screen and on paper, and there at once when printing. */
function qrPath(text: string): { side: number; d: string } | null {
  try {
    const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' });
    let d = '';
    for (let y = 0; y < modules.size; y++) {
      for (let x = 0; x < modules.size; x++) {
        if (!modules.get(y, x)) continue;
        const from = x;
        while (x + 1 < modules.size && modules.get(y, x + 1)) x++;
        const w = x - from + 1;
        d += `M${from + QUIET} ${y + QUIET}h${w}v1h-${w}z`;
      }
    }
    return { side: modules.size + QUIET * 2, d };
  } catch (err) {
    console.error('Failed to generate UPI QR code:', err);
    return null;
  }
}

const rupees = (n: number) =>
  `₹${n.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;

export const UpiQrCode: React.FC<UpiQrCodeProps> = ({
  amount,
  note,
  size = 110,
  className = '',
  showScanText = true,
  showDetails = false,
}) => {
  const numAmount = amount != null && !isNaN(Number(amount)) ? Number(amount) : 0;
  const upiUri = buildUpiPaymentUri(numAmount, note);
  const qr = useMemo(() => qrPath(upiUri), [upiUri]);

  return (
    <div
      className={`pys-upi-qr-container ${className}`}
      style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', flexShrink: 0 }}
    >
      {qr ? (
        <svg
          data-upi-qr=""
          role="img"
          aria-label={`UPI QR code${numAmount > 0 ? ` to pay ${rupees(numAmount)}` : ''}, UPI ID ${COMPANY_BANK_DETAILS.upiId}`}
          viewBox={`0 0 ${qr.side} ${qr.side}`}
          width={size}
          height={size}
          shapeRendering="crispEdges"
          style={{ display: 'block', border: '1px solid var(--border-default, #cbd5e1)', borderRadius: 4, boxSizing: 'content-box' }}
        >
          <rect width={qr.side} height={qr.side} fill="#ffffff" />
          <path fill="#000000" d={qr.d} />
        </svg>
      ) : (
        <div role="alert" style={{ width: size, fontSize: '11px', color: 'var(--color-error-solid, #dc2626)' }}>
          The QR code could not be made. Use the UPI ID.
        </div>
      )}

      {showScanText && (
        <div style={{ marginTop: 4, fontSize: '11px', fontWeight: 600, color: 'var(--text-primary, #334155)' }}>
          {numAmount > 0 ? `Scan to pay ${rupees(numAmount)}` : 'Scan to pay by UPI'}
        </div>
      )}

      {showDetails && (
        <div style={{ marginTop: 2, fontSize: '10px', color: 'var(--text-secondary, #64748b)' }}>
          UPI: {COMPANY_BANK_DETAILS.upiId}
        </div>
      )}
    </div>
  );
};

/** The payment code on a printed bill or quotation: the amount still due, or a line saying nothing is due. */
export const PrintedUpiPayment: React.FC<{ amount: number; note: string }> = ({ amount, note }) =>
  amount > 0 ? (
    <div style={{ flex: '0 0 auto', textAlign: 'center', fontSize: '11px', color: '#475569', lineHeight: 1.45 }}>
      <UpiQrCode amount={amount} note={note} size={132} showScanText={false} />
      <div style={{ marginTop: 4, fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>Scan to pay {rupees(amount)}</div>
      <div>GPay, PhonePe, Paytm, BHIM</div>
    </div>
  ) : (
    <div style={{ flex: '0 0 auto', alignSelf: 'center', fontSize: '12px', fontWeight: 700, color: '#15803d' }}>
      Nothing left to pay.
      <br />
      Thank you.
    </div>
  );
