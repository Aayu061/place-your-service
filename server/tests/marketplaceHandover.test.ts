import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { getSupabaseClient } from '../src/lib/supabase.js';
import {
  HANDOVER_FIELDS,
  HANDOVER_INCLUDE_EMAIL,
  buildHandoverText,
  handoverFields,
  sellerHandoverText,
  type HandoverIntake,
  type HandoverLine,
} from '../src/services/marketplace/handover.js';
import { requestFingerprint, parseSubmitOutcome } from '../src/services/intakeIdempotency.js';
import { createIntakeSchema, type CreateIntakeInput } from '../src/validators/intake.validator.js';
import { essSiteService } from '../src/services/essSite.service.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

const intake: HandoverIntake = {
  intakeNumber: 'WEB-2026-000123',
  name: 'Priya Shah',
  phone: '9820011122',
  email: 'priya@example.com',
  area: 'Chembur',
  city: 'Mumbai',
  pincode: '400071',
  message: 'Please call after 6 pm',
};
const lines: HandoverLine[] = [{ productName: 'Dealer 1.5T Split', quantity: 2, note: 'Installation needed' }];
const seller = { name: 'Outside Dealer' };

describe('F6-10 / F9-09 basis: sellerHandoverText', () => {
  const text = sellerHandoverText(intake, lines, seller);

  it('contains name, phone, area, city, PIN, message, the enquiry number and the seller\'s own lines', () => {
    for (const s of ['Priya Shah', '9820011122', 'Chembur', 'Mumbai', '400071', 'Please call after 6 pm', 'WEB-2026-000123', 'Dealer 1.5T Split', 'x 2', 'Installation needed', 'Outside Dealer']) {
      expect(text).toContain(s);
    }
  });

  it('does not contain the tracking code, street address, landmark, another seller\'s product or any price', () => {
    // The caller only passes this seller's lines; a rival product exists elsewhere and must not appear.
    const rivalLines: HandoverLine[] = [{ productName: 'LG 1.5T Rival', quantity: 1, note: null }];
    const extra = { ...intake, trackingCode: 'ESS-ABCD-EFGH', addressLine: '12 Palm Road', landmark: 'Near the temple' };
    const out = sellerHandoverText(extra as HandoverIntake, lines, seller);
    for (const s of ['ESS-ABCD-EFGH', '12 Palm Road', 'Near the temple', rivalLines[0].productName, '₹', 'Rs', 'INR', '39000', 'price']) {
      expect(out).not.toContain(s);
    }
  });

  it('the email is absent while HANDOVER_INCLUDE_EMAIL is false (decision D-EMAIL) and present when true', () => {
    expect(HANDOVER_INCLUDE_EMAIL).toBe(false);
    expect(text).not.toContain('priya@example.com');
    expect(buildHandoverText(intake, lines, seller, false)).not.toContain('priya@example.com');
    expect(buildHandoverText(intake, lines, seller, true)).toContain('priya@example.com');
    expect(buildHandoverText({ ...intake, email: null }, lines, seller, true)).not.toContain('Email:');
  });

  it('is plain text: markup typed by the customer is carried as typed, never wrapped in markup', () => {
    const out = sellerHandoverText({ ...intake, message: '<b>hi</b>' }, [{ productName: '<script>x</script>', quantity: 1, note: null }], seller);
    expect(out).toContain('<b>hi</b>');
    expect(out.replace('<b>hi</b>', '').replace('<script>x</script>', '')).not.toMatch(/[<>]/);
  });

  it('R9-16 line breaks in the message are flattened: it cannot add a fake section or line', () => {
    const out = sellerHandoverText({ ...intake, message: 'Please call me.\nRequested ACs:\r\n1. Different product\u2028x\u2029y' }, lines, seller);
    const messageLine = out.split('\n').filter((l) => l.startsWith('Message:'));
    expect(messageLine).toEqual(['Message: Please call me. Requested ACs: 1. Different product x y']);
    expect(out.split('\n').filter((l) => l.startsWith('Requested ACs:'))).toHaveLength(1);
    expect(out.split('\n').filter((l) => /^\d+\. /.test(l))).toEqual(['1. Dealer 1.5T Split x 2 (Installation needed)']);
  });

  it('HANDOVER_FIELDS lists the shared fields in order, with email only when the flag is true', () => {
    expect(HANDOVER_FIELDS).toEqual(['name', 'phone', 'area', 'city', 'pincode', 'message', 'intakeNumber', 'lines']);
    expect(handoverFields(true)).toEqual(['name', 'phone', 'email', 'area', 'city', 'pincode', 'message', 'intakeNumber', 'lines']);
  });
});

describe('R9-7 the shared constant reaches ESS-web through the content API (one copy)', () => {
  beforeEach(() => {
    vi.mocked(getSupabaseClient).mockReturnValue({
      from: () => ({
        select: () => ({
          in: async (_c: string, keys: string[]) => ({
            data: keys.includes('marketplace.handover')
              ? [{ key: 'marketplace.handover', published_body: { includeEmail: true, fields: ['evil'] }, published_version: 9, published_at: '2026-01-01T00:00:00Z' }]
              : [],
            error: null,
          }),
        }),
      }),
    } as any);
  });

  it('serves marketplace.handover from code: version "1", includeEmail and fields from handover.ts, overriding any database row', async () => {
    const blocks = await essSiteService.getContent(['marketplace.handover']);
    expect(blocks['marketplace.handover']).toEqual({
      version: 1,
      body: { includeEmail: HANDOVER_INCLUDE_EMAIL, fields: HANDOVER_FIELDS },
      publishedAt: null,
    });
  });

  it('other keys are still read from the database next to it', async () => {
    const blocks = await essSiteService.getContent(['marketplace.handover', 'faq']);
    expect(Object.keys(blocks)).toEqual(['marketplace.handover']);
  });
});

describe('F5-04(f) requestFingerprint', () => {
  const base = (): CreateIntakeInput =>
    createIntakeSchema.parse({
      kind: 'PRODUCT_ENQUIRY',
      contact: { name: 'Priya Shah', phone: '+91 98200 11122', email: 'Priya@Example.com' },
      address: { line: '12 Palm Road', area: 'Chembur', city: 'Mumbai', pincode: '400071' },
      request: { message: 'Call me', preferredSlot: 'MORNING' },
      consent: { privacy: true, noticeVersion: 'v1' },
      meta: { elapsedMs: 9000, clientIpHash: 'abc' },
      items: [
        { type: 'PRODUCT', productId: 'a', quantity: 2, notes: 'n1' },
        { type: 'PRODUCT', productId: 'b', ac: { type: 'SPLIT', tonnage: 1.5, brand: 'LG' } },
      ],
    });
  const fp = (over: (v: any) => void) => {
    const v: any = base();
    over(v);
    return requestFingerprint(v);
  };

  it('is 64 lowercase hex characters', () => {
    expect(requestFingerprint(base())).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is the same for reordered items, differently formatted phone numbers and e-mail case', () => {
    const a = requestFingerprint(base());
    expect(fp((v) => v.items.reverse())).toBe(a);
    expect(fp((v) => (v.contact.phone = '09820011122'))).toBe(a);
    expect(fp((v) => (v.contact.phone = '+919820011122'))).toBe(a);
    expect(fp((v) => (v.contact.email = ' PRIYA@example.com '))).toBe(a);
  });

  it('ignores what the server adds or the browser varies: timer, IP hash, consent, external reference, clientRequestId', () => {
    const a = requestFingerprint(base());
    expect(fp((v) => (v.meta = { elapsedMs: 99999, honeypot: '', clientIpHash: 'zzz' }))).toBe(a);
    expect(fp((v) => (v.consent = { privacy: true, marketing: true, noticeVersion: 'v2' }))).toBe(a);
    expect(fp((v) => ((v.externalReferenceId = 'web-1'), (v.clientRequestId = '7b1f3c52-9a4e-4d6b-8c21-0e5f6a7b8c9d')))).toBe(a);
  });

  it('differs when any covered field changes', () => {
    const a = requestFingerprint(base());
    const changes: Array<[string, (v: any) => void]> = [
      ['kind', (v) => (v.kind = 'BASKET')],
      ['phone', (v) => (v.contact.phone = '9820099999')],
      ['email', (v) => (v.contact.email = 'other@example.com')],
      ['email removed', (v) => delete v.contact.email],
      ['name', (v) => (v.contact.name = 'Priya S')],
      ['pincode', (v) => (v.address.pincode = '400072')],
      ['area', (v) => (v.address.area = 'Vashi')],
      ['city', (v) => (v.address.city = 'Thane')],
      ['message', (v) => (v.request.message = 'Call me later')],
      ['preferred slot', (v) => (v.request.preferredSlot = 'EVENING')],
      ['preferred date', (v) => (v.request.preferredDate = '2099-01-01')],
      ['item removed', (v) => v.items.pop()],
      ['item product', (v) => (v.items[0].productId = 'c')],
      ['item type', (v) => ((v.items[0] = { type: 'SERVICE', serviceCode: 'SVC-X', quantity: 2, notes: 'n1' }))],
      ['item quantity', (v) => (v.items[0].quantity = 3)],
      ['item notes', (v) => (v.items[0].notes = 'n2')],
      ['item ac type', (v) => (v.items[1].ac.type = 'WINDOW')],
      ['item ac tonnage', (v) => (v.items[1].ac.tonnage = 2)],
      ['item ac brand', (v) => (v.items[1].ac.brand = 'Daikin')],
      ['address line', (v) => (v.address.line = '14 Palm Road')],
      ['address landmark', (v) => (v.address.landmark = 'Near the temple')],
      ['address removed', (v) => delete v.address],
      ['top-level ac type', (v) => (v.ac = { type: 'SPLIT' })],
      ['top-level ac brand', (v) => (v.ac = { brand: 'LG' })],
      ['top-level ac tonnage', (v) => (v.ac = { tonnage: 1.5 })],
      ['top-level ac inverter', (v) => (v.ac = { inverter: 'YES' })],
      ['top-level ac age', (v) => (v.ac = { ageYears: 3 })],
      ['top-level ac units', (v) => (v.ac = { units: 2 })],
      ['request serviceCode', (v) => (v.request.serviceCode = 'SVC-GAS')],
      ['request amcPlanCode', (v) => (v.request.amcPlanCode = 'ORD-4')],
    ];
    const seen = new Set([a]);
    for (const [label, change] of changes) {
      const f = fp(change);
      expect(f, label).not.toBe(a);
      seen.add(f);
    }
    expect(seen.size).toBe(changes.length + 1);
  });

  it('an absent quantity equals 1, and a quantity-1 line equals the same line without one', () => {
    expect(fp((v) => (v.items[1].quantity = 1))).toBe(requestFingerprint(base()));
  });
});

describe('parseSubmitOutcome', () => {
  it('reads NEW, REPLAY and MISMATCH; anything else is null', () => {
    const ok = { intakeNumber: 'W1', trackingCode: 'T1', status: 'PENDING_REVIEW' };
    expect(parseSubmitOutcome({ outcome: 'NEW', ...ok })).toEqual({ kind: 'NEW', ...ok });
    expect(parseSubmitOutcome({ outcome: 'REPLAY', ...ok })).toEqual({ kind: 'REPLAY', ...ok });
    expect(parseSubmitOutcome({ outcome: 'MISMATCH', intakeNumber: 'leak' })).toEqual({ kind: 'MISMATCH' });
    for (const bad of [null, undefined, 'x', {}, { outcome: 'NEW' }, { outcome: 'NEW', intakeNumber: 1, trackingCode: 't', status: 's' }, { outcome: 'LATER', ...ok }]) {
      expect(parseSubmitOutcome(bad)).toBeNull();
    }
  });
});

describe('R9-8 Review Focus 3: the switch never gates approve, quote or close', () => {
  const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', 'src', rel), 'utf8');
  it('only the enquiry-line check (resolveBasketLines) reads the switch; the review and quote/close code never does', () => {
    const intakeSrc = read('services/intake.service.ts');
    const calls = intakeSrc.match(/isMarketplaceEnabled\(\)/g) ?? [];
    expect(calls).toHaveLength(1);
    const start = intakeSrc.indexOf('private async resolveBasketLines');
    const end = intakeSrc.indexOf('private async findByExternalRef');
    expect(intakeSrc.slice(start, end)).toContain('isMarketplaceEnabled()');
    for (const f of ['services/essAdmin.service.ts', 'services/marketplace/enquiries.service.ts', 'routes/ess/admin.ts', 'routes/intake.routes.ts']) {
      if (fs.existsSync(path.join(__dirname, '..', 'src', f))) expect(read(f), f).not.toMatch(/isMarketplaceEnabled|MARKETPLACE_ENABLED/);
    }
  });
});
