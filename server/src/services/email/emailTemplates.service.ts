import { legacyBillTax, type BillTax } from '../../domain/gst.js';
import { ESS_ADDRESS, OFFICE_ADDRESS } from '../../config/businessAddresses.js';

export function escapeEmailHtml(val: unknown): string {
  return String(val ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return ch;
    }
  });
}

/**
 * ESS "Cool Air" email colours (same tokens as the ESS website, plan §5A.2). Text/background
 * pairs meet WCAG AA; cyan is only used for the thin accent bar, never for small text.
 */
export const EMAIL_BRAND = {
  frost: '#F3F7FA',
  paper: '#FFFFFF',
  navy: '#0F2340',
  slate: '#4A5B70',
  line: '#D6E1EA',
  cyan: '#1AA7C9',
  deepCyan: '#0B7A99',
} as const;

/** Hosted copy of the transparent ESS logo (PYS public/brand). Alt text keeps emails readable when images are blocked. */
export const ESS_EMAIL_LOGO_URL = 'https://place-your-service.vercel.app/brand/ess-logo-512.png';

/**
 * Shared layout for every customer email (intake receipts, confirmations, status updates,
 * reports, invoices, AMC). Table-based so it renders in Gmail, Outlook and phone mail apps.
 */
export function wrapBrandedEmailLayout(opts: {
  title: string;
  badgeText?: string;
  badgeColor?: string;
  badgeBg?: string;
  bodyHtml: string;
}): string {
  const b = EMAIL_BRAND;
  const badgeHtml = opts.badgeText
    ? `<span style="display:inline-block;padding:4px 10px;border-radius:999px;font-size:11.5px;font-weight:700;letter-spacing:0.04em;background:${opts.badgeBg || '#e0f2fe'};color:${opts.badgeColor || '#0369a1'};">${escapeEmailHtml(opts.badgeText)}</span>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${escapeEmailHtml(opts.title)}</title>
</head>
<body style="margin:0;padding:0;background:${b.frost};font-family:Archivo,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:${b.navy};">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${b.frost};">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:640px;background:${b.paper};border:1px solid ${b.line};border-radius:14px;">
          <tr><td style="height:4px;background:${b.cyan};border-radius:14px 14px 0 0;font-size:0;line-height:0;">&nbsp;</td></tr>
          <tr>
            <td style="padding:24px 28px 16px;border-bottom:1px solid ${b.line};">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td width="64" valign="top" style="padding-right:14px;">
                    <img src="${ESS_EMAIL_LOGO_URL}" width="56" height="56" alt="ESS" style="display:block;border:0;width:56px;height:56px;">
                  </td>
                  <td valign="top">
                    <div style="font-size:20px;font-weight:700;letter-spacing:-0.01em;color:${b.navy};">Extreme Sales &amp; Services</div>
                    <div style="margin-top:2px;font-size:12.5px;color:${b.deepCyan};font-weight:600;">AC sales, servicing, repairs and AMC</div>
                  </td>
                  <td valign="top" align="right">${badgeHtml}</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 28px;font-size:15px;line-height:1.55;color:${b.navy};">
              ${opts.bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px 24px;border-top:1px solid ${b.line};font-size:11.5px;line-height:1.5;color:${b.slate};">
              Office: ${escapeEmailHtml(OFFICE_ADDRESS)}<br>
              Billing: ${escapeEmailHtml(ESS_ADDRESS)}<br>
              Tel: +91 7977805245 / 9969423500 · Email: <a href="mailto:extremess0121@gmail.com" style="color:${b.deepCyan};">extremess0121@gmail.com</a> · GSTIN: 27ANTPP9778J1ZO<br>
              Questions? Reply to this email or call +91 7977805245.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export interface PaymentInvoiceEmailInput {
  paymentNumber: string;
  status: string;
  createdAt: string;
  totalDue: number;
  totalPaid: number;
  balance: number;
  customerName: string;
  /** Business customers: their company and GST number go on the invoice. */
  companyName?: string | null;
  gstNumber?: string | null;
  customerCode: string;
  customerPhone: string;
  customerAddress: string;
  serviceInfo: string;
  /** S11c: the bill's stored GST (taxFromSnapshot). Left out: shown as 18% included (bills made before S11c). */
  tax?: BillTax & { legacy?: boolean };
  isReceiptOnly?: boolean;
  transactions: Array<{
    created_at: string;
    payment_method: string;
    amount: number;
    external_payment_reference?: string | null;
    notes?: string | null;
  }>;
}

/** The UPI pay link for an invoice balance (also used by the customer website invoice page, S11b). */
export function buildUpiPayLink(paymentNumber: string, balance: number): string {
  return `upi://pay?pa=7977805245-1@okbizaxis&pn=Extreme%20Sales%20and%20Services&am=${balance.toFixed(2)}&cu=INR&tn=Invoice%20${encodeURIComponent(paymentNumber)}`;
}

const inr = (v: number) => v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** The invoice's GST lines (label, amount), from the bill's stored tax. Empty for a bill without GST. */
export function invoiceTaxLines(tax: BillTax): Array<[string, number]> {
  if (tax.treatment === 'NONE') return [];
  const lines: Array<[string, number]> = [[`Taxable value`, tax.taxable]];
  if (tax.supplyType === 'INTER') {
    lines.push([`IGST @ ${tax.ratePercent}%`, tax.igst]);
  } else {
    const half = tax.ratePercent / 2;
    lines.push([`CGST @ ${half}%`, tax.cgst], [`SGST @ ${half}%`, tax.sgst]);
  }
  return lines;
}

/** How the invoice total is described: "Includes 18% GST", "GST 18% added", or "No GST". */
export function invoiceTotalNote(tax: BillTax): string {
  if (tax.treatment === 'NONE') return 'No GST';
  return tax.treatment === 'EXCLUSIVE' ? `GST ${tax.ratePercent}% added` : `Includes ${tax.ratePercent}% GST`;
}

export function buildPaymentInvoiceTemplate(input: PaymentInvoiceEmailInput) {
  const {
    paymentNumber,
    status,
    createdAt,
    totalDue,
    totalPaid,
    balance,
    customerName,
    customerCode,
    customerPhone,
    customerAddress,
    serviceInfo,
    transactions,
  } = input;
  const tax = input.tax ?? legacyBillTax(totalDue);
  const taxLines = invoiceTaxLines(tax);
  const totalNote = invoiceTotalNote(tax);
  const isSettled = balance <= 0 || status === 'COMPLETED';
  const docTitle = input.isReceiptOnly || isSettled ? 'Payment Receipt & Settled Tax Invoice' : 'Tax Invoice & Payment Receipt';
  const upiPayLink = buildUpiPayLink(paymentNumber, balance);
  const subject = `${isSettled ? 'Payment Receipt (Paid)' : 'Tax Invoice'} — ${paymentNumber} | Extreme Sales & Services`;

  const txLines = transactions.map(
    (t) =>
      `• ${new Date(t.created_at).toLocaleDateString('en-IN')}: ₹${Number(t.amount).toLocaleString('en-IN', { minimumFractionDigits: 2 })} via ${t.payment_method}${t.external_payment_reference ? ` (Ref: ${t.external_payment_reference})` : ''}`
  );

  const text = [
    `${docTitle} — ${paymentNumber}`,
    `Extreme Sales & Services (Place Your Service Platform)`,
    `Office: ${OFFICE_ADDRESS}`,
    `Billing: ${ESS_ADDRESS}`,
    `Tel: +91 7977805245 / 9969423500 | Email: extremess0121@gmail.com | GSTIN: 27ANTPP9778J1ZO`,
    `---`,
    `Billed To: ${input.companyName ? `${input.companyName}, attn. ` : ''}${customerName} (${customerCode})`,
    input.gstNumber ? `Customer GSTIN: ${input.gstNumber}` : '',
    `Phone: ${customerPhone}`,
    `Address: ${customerAddress}`,
    `---`,
    `Service Information: ${serviceInfo}`,
    `---`,
    ...taxLines.map(([label, amount]) => `${label}: INR ${inr(amount)}`),
    `Total Invoice Amount: INR ${totalDue.toLocaleString('en-IN', { minimumFractionDigits: 2 })} (${totalNote})`,
    `Total Amount Paid:    INR ${totalPaid.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`,
    `Outstanding Balance:  INR ${balance.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`,
    `Payment Status:       ${status}`,
    txLines.length ? `\nPayment Transactions Recorded:\n${txLines.join('\n')}` : '',
    `---`,
    `Bank: State Bank of India | Current A/C: 41846055894 | IFSC: SBIN0071073 | UPI: 7977805245-1@okbizaxis`,
    balance > 0 ? `Instant UPI Pay Link: ${upiPayLink}` : 'Invoice fully settled. Thank you!',
  ]
    .filter(Boolean)
    .join('\n\n');

  const bodyHtml = `
    <div style="display:flex;justify-content:space-between;margin-bottom:20px;">
      <div>
        <h2 style="font-size:18px;color:#0f172a;margin:0;">${escapeEmailHtml(docTitle)}</h2>
        <p style="margin:4px 0 0;font-size:13px;color:#64748b;">Invoice #: <strong>${escapeEmailHtml(paymentNumber)}</strong></p>
        <p style="margin:2px 0 0;font-size:12px;color:#64748b;">Date: ${new Date(createdAt).toLocaleDateString('en-IN')}</p>
      </div>
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:14px;margin-bottom:20px;">
      <div>
        <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;">Customer / Billed To</p>
        <p style="margin:0;font-size:13.5px;font-weight:600;color:#0f172a;">${escapeEmailHtml(input.companyName || customerName)}</p>
        ${input.companyName ? `<p style="margin:2px 0 0;font-size:12px;color:#475569;">Attn: ${escapeEmailHtml(customerName)}</p>` : ''}
        ${input.gstNumber ? `<p style="margin:2px 0 0;font-size:12px;color:#0f172a;">GSTIN: <strong>${escapeEmailHtml(input.gstNumber)}</strong></p>` : ''}
        <p style="margin:2px 0 0;font-size:12px;color:#475569;">Code: ${escapeEmailHtml(customerCode)} | Phone: ${escapeEmailHtml(customerPhone)}</p>
        <p style="margin:4px 0 0;font-size:11.5px;color:#64748b;">${escapeEmailHtml(customerAddress)}</p>
      </div>
      <div>
        <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;">Service Details</p>
        <p style="margin:0;font-size:12.5px;color:#334155;line-height:1.45;">${escapeEmailHtml(serviceInfo)}</p>
      </div>
    </div>

    <table style="width:100%;border-collapse:collapse;margin-bottom:20px;font-size:13px;">
      <thead>
        <tr style="background:#f1f5f9;border-bottom:2px solid #cbd5e1;text-align:left;">
          <th style="padding:10px 12px;color:#334155;">Description</th>
          <th style="padding:10px 12px;color:#334155;text-align:right;">Amount (INR)</th>
        </tr>
      </thead>
      <tbody>
        ${taxLines
          .map(
            ([label, amount]) => `<tr style="border-bottom:1px solid #e2e8f0;color:#475569;">
          <td style="padding:8px 12px;">${escapeEmailHtml(label)}</td>
          <td style="padding:8px 12px;text-align:right;">₹${inr(amount)}</td>
        </tr>`
          )
          .join('')}
        <tr style="border-bottom:1px solid #e2e8f0;">
          <td style="padding:10px 12px;">Total Invoice Amount (${escapeEmailHtml(totalNote)})</td>
          <td style="padding:10px 12px;text-align:right;font-weight:600;">₹${totalDue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
        </tr>
        <tr style="border-bottom:1px solid #e2e8f0;color:#15803d;">
          <td style="padding:10px 12px;">Total Amount Paid</td>
          <td style="padding:10px 12px;text-align:right;font-weight:600;">₹${totalPaid.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
        </tr>
        <tr style="background:#f8fafc;">
          <td style="padding:12px;font-weight:700;font-size:14px;color:#0f172a;">Outstanding Balance Due</td>
          <td style="padding:12px;text-align:right;font-weight:700;font-size:14px;color:${balance > 0 ? '#dc2626' : '#15803d'};">₹${balance.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
        </tr>
      </tbody>
    </table>

    ${
      transactions.length > 0
        ? `
      <div style="margin-bottom:20px;">
        <p style="margin:0 0 8px;font-size:12px;font-weight:700;color:#334155;text-transform:uppercase;">Payment Transaction History</p>
        <table style="width:100%;border-collapse:collapse;font-size:12px;border:1px solid #e2e8f0;">
          <thead>
            <tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;text-align:left;color:#64748b;">
              <th style="padding:6px 8px;">Date</th>
              <th style="padding:6px 8px;">Method</th>
              <th style="padding:6px 8px;">Reference</th>
              <th style="padding:6px 8px;text-align:right;">Amount</th>
            </tr>
          </thead>
          <tbody>
            ${transactions
              .map(
                (t) => `
              <tr style="border-bottom:1px solid #f1f5f9;">
                <td style="padding:6px 8px;">${new Date(t.created_at).toLocaleDateString('en-IN')}</td>
                <td style="padding:6px 8px;">${escapeEmailHtml(t.payment_method)}</td>
                <td style="padding:6px 8px;color:#64748b;">${escapeEmailHtml(t.external_payment_reference || t.notes || '-')}</td>
                <td style="padding:6px 8px;text-align:right;font-weight:600;">INR ${Number(t.amount).toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>`
        : ''
    }

    <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:14px;margin-bottom:20px;">
      <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:#0f172a;">Bank &amp; Payment Settlement Details</p>
      <p style="margin:0;font-size:12px;color:#475569;line-height:1.5;">
        Bank: <strong>State Bank of India</strong> | Current A/C No: <strong>41846055894</strong> | IFSC: <strong>SBIN0071073</strong><br>
        Payee: <strong>Extreme Sales And Services</strong> | UPI ID: <strong>7977805245-1@okbizaxis</strong>
      </p>
      ${
        balance > 0
          ? `<div style="margin-top:10px;"><a href="${upiPayLink}" style="display:inline-block;padding:8px 14px;background:#0284c7;color:#ffffff;text-decoration:none;border-radius:4px;font-size:12px;font-weight:600;">Pay Balance ₹${balance.toFixed(2)} via UPI</a></div>`
          : ''
      }
    </div>`;

  const html = wrapBrandedEmailLayout({
    title: subject,
    badgeText: status,
    badgeBg: status === 'COMPLETED' ? '#dcfce7' : status === 'PARTIAL' ? '#fef3c7' : '#fee2e2',
    badgeColor: status === 'COMPLETED' ? '#15803d' : status === 'PARTIAL' ? '#b45309' : '#b91c1c',
    bodyHtml,
  });

  return { subject, html, text };
}

export function buildAmcExpiryReminderTemplate(input: {
  contractNumber: string;
  customerName: string;
  endDate: string;
  daysRemaining: number;
  planName?: string | null;
  totalAmount?: number | null;
}) {
  const urgencyLabel = input.daysRemaining <= 7 ? 'FINAL RENEWAL NOTICE' : 'RENEWAL REMINDER';
  const subject = `[${input.daysRemaining}d Left] AMC Renewal Reminder — ${input.contractNumber} | Extreme Sales & Services`;
  const text = [
    `${urgencyLabel}: AMC Contract ${input.contractNumber}`,
    `Dear ${input.customerName},`,
    `Your Annual Maintenance Contract (${input.contractNumber}${input.planName ? ` — ${input.planName}` : ''}) expires on ${input.endDate} (${input.daysRemaining} days remaining).`,
    input.totalAmount ? `Current Contract Value: INR ${Number(input.totalAmount).toLocaleString('en-IN')}` : '',
    `Reply to this email or call +91 7977805245 / 9969423500 to renew without service interruption.`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const bodyHtml = `
    <h2 style="font-size:18px;margin:0 0 8px;color:#0f172a;">AMC Contract Renewal Reminder</h2>
    <p style="font-size:13.5px;color:#334155;line-height:1.5;">Dear <strong>${escapeEmailHtml(input.customerName)}</strong>,</p>
    <p style="font-size:13.5px;color:#334155;line-height:1.5;">
      Your Annual Maintenance Contract <strong>${escapeEmailHtml(input.contractNumber)}</strong>
      ${input.planName ? `(${escapeEmailHtml(input.planName)})` : ''} is scheduled to expire on
      <strong>${escapeEmailHtml(input.endDate)}</strong> (<strong>${input.daysRemaining} day(s)</strong> remaining).
    </p>
    <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:6px;padding:14px;margin:16px 0;font-size:13px;color:#92400e;">
      Renew before <strong>${escapeEmailHtml(input.endDate)}</strong> to maintain uninterrupted preventive maintenance coverage and priority breakdown support.
    </div>
    <p style="font-size:13px;color:#475569;">Reply directly to this email or contact us at +91 7977805245 for an updated renewal quotation.</p>`;

  const html = wrapBrandedEmailLayout({
    title: subject,
    badgeText: urgencyLabel,
    badgeBg: input.daysRemaining <= 7 ? '#fee2e2' : '#fef3c7',
    badgeColor: input.daysRemaining <= 7 ? '#b91c1c' : '#b45309',
    bodyHtml,
  });

  return { subject, html, text };
}

export function buildDispatchConfirmationTemplate(input: {
  scheduleNumber: string;
  customerName: string;
  scheduledDate: string;
  technicianName: string;
  serviceType: string;
  siteName?: string | null;
}) {
  const subject = `Technician Dispatched (${input.scheduleNumber}) — Scheduled ${input.scheduledDate} | Extreme Sales & Services`;
  const text = [
    `Technician Dispatch Confirmation — ${input.scheduleNumber}`,
    `Dear ${input.customerName},`,
    `Our technician ${input.technicianName} has been assigned/dispatched for your ${input.serviceType} visit on ${input.scheduledDate}${input.siteName ? ` at ${input.siteName}` : ''}.`,
    `For coordination, call +91 7977805245.`,
  ].join('\n\n');

  const bodyHtml = `
    <h2 style="font-size:18px;margin:0 0 8px;color:#0f172a;">Technician Dispatch Confirmation</h2>
    <p style="font-size:13.5px;color:#334155;line-height:1.5;">Dear <strong>${escapeEmailHtml(input.customerName)}</strong>,</p>
    <p style="font-size:13.5px;color:#334155;line-height:1.5;">
      Technician <strong>${escapeEmailHtml(input.technicianName)}</strong> is scheduled/en-route for your
      <strong>${escapeEmailHtml(input.serviceType)}</strong> visit (Schedule <strong>${escapeEmailHtml(input.scheduleNumber)}</strong>) on
      <strong>${escapeEmailHtml(input.scheduledDate)}</strong>${input.siteName ? ` at <strong>${escapeEmailHtml(input.siteName)}</strong>` : ''}.
    </p>`;

  const html = wrapBrandedEmailLayout({
    title: subject,
    badgeText: 'DISPATCHED',
    badgeBg: '#dbeafe',
    badgeColor: '#1d4ed8',
    bodyHtml,
  });

  return { subject, html, text };
}

export function buildDiagnosticTestEmailTemplate(input: {
  recipientEmail: string;
  sentByEmail?: string | null;
  fromEmail: string;
  replyTo: string;
  sandboxMode: boolean;
}) {
  const subject = 'PYS Resend Email Diagnostic Test — Extreme Sales & Services';
  const text = [
    'This is a diagnostic test email from Place Your Service (PYS).',
    `From: ${input.fromEmail}`,
    `Reply-To: ${input.replyTo}`,
    `Sandbox Mode: ${input.sandboxMode ? 'Yes (@resend.dev)' : 'No (Verified Custom Domain)'}`,
    `Triggered By: ${input.sentByEmail || 'Admin User'}`,
  ].join('\n');

  const bodyHtml = `
    <h2 style="font-size:18px;margin:0 0 8px;color:#0f172a;">Resend Email Diagnostic Verification</h2>
    <p style="font-size:13.5px;color:#334155;">Your PYS backend successfully authenticated and dispatched this test email through Resend.</p>
    <table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:12px;">
      <tr><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;color:#64748b;">Sender</td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;"><code>${escapeEmailHtml(input.fromEmail)}</code></td></tr>
      <tr><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;color:#64748b;">Reply-To</td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;"><code>${escapeEmailHtml(input.replyTo)}</code></td></tr>
      <tr><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;color:#64748b;">Mode</td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;">${input.sandboxMode ? 'Resend Sandbox (@resend.dev)' : 'Production Domain'}</td></tr>
      <tr><td style="padding:6px 8px;color:#64748b;">Recipient</td><td style="padding:6px 8px;">${escapeEmailHtml(input.recipientEmail)}</td></tr>
    </table>`;

  const html = wrapBrandedEmailLayout({
    title: subject,
    badgeText: 'TEST PASSED',
    badgeBg: '#dcfce7',
    badgeColor: '#15803d',
    bodyHtml,
  });

  return { subject, html, text };
}

