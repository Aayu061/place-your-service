import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ESS_ADDRESS, OFFICE_ADDRESS } from '../src/config/businessAddresses.js';
import { buildPaymentInvoiceTemplate } from '../src/services/email/emailTemplates.service.js';

/** S12 / E4: one ESS address and one office address; wrong variants found on 28 Nov 2026 must not come back. */
const WRONG = [/1\/1, Samrat Ashok Nagar/, /400071/, /shell colony/i, /khanda colony/i, /sector 12/i];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('business addresses (S12 / E4)', () => {
  it('are the addresses the owner confirmed', () => {
    expect(ESS_ADDRESS).toBe('204 Kokan Residency, 2nd floor, Vikas Wadi, Nr J P Bar, Devad, New Panvel, Maharashtra 410206, India');
    expect(OFFICE_ADDRESS).toBe('Shop No. 1, Extreme Sales & Services, near Ashok Nagar Bus Stop, Samrat Ashok Nagar, Govandi, Mumbai, Maharashtra 400043');
  });

  it('no server source file carries an old or different address', () => {
    const src = join(process.cwd(), 'src');
    for (const f of files(src)) {
      const text = readFileSync(f, 'utf8');
      for (const re of WRONG) expect(re.test(text), `${f} matches ${re}`).toBe(false);
    }
  });

  it('the invoice email shows both, from the one source', () => {
    const mail = buildPaymentInvoiceTemplate({
      paymentNumber: 'PAY-1', status: 'PENDING', createdAt: '2026-11-29T10:00:00Z', totalDue: 1180, totalPaid: 0, balance: 1180,
      customerName: 'A', customerCode: 'C1', customerPhone: '9', customerAddress: 'X', serviceInfo: 'S', transactions: [],
    });
    expect(mail.text).toContain(`Office: ${OFFICE_ADDRESS}`);
    expect(mail.text).toContain(`Billing: ${ESS_ADDRESS}`);
  });
});
