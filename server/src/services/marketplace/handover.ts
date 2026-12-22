/**
 * S14 R1 (F5, F6): the only customer data an outside seller gets, as copy text staff paste to the seller.
 * Shared: name, mobile, area, city, PIN code, the customer's message, the enquiry number and the seller's OWN lines
 * (product, quantity, line note). Email only when HANDOVER_INCLUDE_EMAIL is true.
 * Never shared: street address, landmark, tracking code, other sellers' lines, any price.
 *
 * HANDOVER_INCLUDE_EMAIL and HANDOVER_FIELDS are also served to ESS-web as the content block `marketplace.handover`
 * (essSite.service getContent), so the consent wording and this text can never disagree (one constant, no second copy).
 */

/** Owner decision D-EMAIL: stays false until the owner approves sharing the customer's email with sellers. */
export const HANDOVER_INCLUDE_EMAIL = false;

/**
 * The email is shared only if the switch above is on AND the intake's stored privacy-notice version is listed here
 * (web_intakes.privacy_notice_version, written at submit time). A later D-EMAIL flip therefore never applies to
 * customers who consented under older wording. The owner adds a version here when the consent wording that names
 * the email goes live. Empty today: the email is never shared.
 */
export const HANDOVER_EMAIL_CONSENT_VERSIONS: readonly string[] = [];

/** True when this intake's email may go in the copy text (both gates). */
export function handoverIncludesEmail(privacyNoticeVersion: string | null | undefined): boolean {
  return HANDOVER_INCLUDE_EMAIL && privacyNoticeVersion != null && HANDOVER_EMAIL_CONSENT_VERSIONS.includes(privacyNoticeVersion);
}

export type HandoverField = 'name' | 'phone' | 'email' | 'area' | 'city' | 'pincode' | 'message' | 'intakeNumber' | 'lines';

/** Shared fields in the order they appear in the text. */
export function handoverFields(includeEmail: boolean): HandoverField[] {
  return ['name', 'phone', ...(includeEmail ? (['email'] as const) : []), 'area', 'city', 'pincode', 'message', 'intakeNumber', 'lines'];
}

export const HANDOVER_FIELDS: HandoverField[] = handoverFields(HANDOVER_INCLUDE_EMAIL);

export interface HandoverIntake {
  intakeNumber: string;
  name: string;
  phone: string;
  email: string | null;
  area: string | null;
  city: string | null;
  pincode: string | null;
  message: string | null;
}

export interface HandoverLine {
  productName: string;
  quantity: number;
  note: string | null;
}

/** The web_intakes columns the customer fields come from. */
export interface IntakeForHandover {
  kind: string;
  contact_name: string;
  contact_phone: string;
  contact_email: string | null;
  area: string | null;
  address_line: string | null;
  city: string | null;
  pincode: string | null;
  message: string | null;
  privacy_notice_version: string | null;
}

export interface HandoverCustomer {
  name: string;
  phone: string;
  /** Absent, not null, unless both D-EMAIL gates are open. */
  email?: string;
  area: string | null;
  city: string | null;
  pincode: string | null;
  message: string | null;
}

/**
 * The one place that decides the customer fields a seller gets (copy text and seller area alike). Area is the customer's
 * area, or for an AC enquiry the street line the website stored as area; never the landmark.
 */
export function handoverCustomer(intake: IntakeForHandover): HandoverCustomer {
  return {
    name: intake.contact_name,
    phone: intake.contact_phone,
    ...(intake.contact_email && handoverIncludesEmail(intake.privacy_notice_version) ? { email: intake.contact_email } : {}),
    area: intake.area ?? (intake.kind === 'PRODUCT_ENQUIRY' ? intake.address_line ?? null : null),
    city: intake.city ?? null,
    pincode: intake.pincode ?? null,
    message: intake.message ?? null,
  };
}

const clean = (v: string | null | undefined): string => (v ?? '').replace(/\s+/g, ' ').trim();

/** Pure builder: `lines` must already be this seller's own lines. Plain text, never markup. */
export function buildHandoverText(
  intake: HandoverIntake,
  lines: HandoverLine[],
  seller: { name: string },
  includeEmail: boolean,
): string {
  const out: string[] = [];
  out.push(`Enquiry ${clean(intake.intakeNumber)} for ${clean(seller.name)}`);
  out.push(`Name: ${clean(intake.name)}`);
  out.push(`Mobile: ${clean(intake.phone)}`);
  if (includeEmail && clean(intake.email)) out.push(`Email: ${clean(intake.email)}`);
  const area = clean(intake.area);
  const city = clean(intake.city);
  const pin = clean(intake.pincode);
  if (area) out.push(`Area: ${area}`);
  if (city) out.push(`City: ${city}`);
  if (pin) out.push(`PIN code: ${pin}`);
  const message = clean(intake.message); // flattened like every other field: a customer cannot fake a section or a line
  if (message) out.push(`Message: ${message}`);
  out.push('Requested ACs:');
  lines.forEach((l, i) => {
    const note = clean(l.note);
    out.push(`${i + 1}. ${clean(l.productName)} x ${l.quantity}${note ? ` (${note})` : ''}`);
  });
  return out.join('\n');
}

export function sellerHandoverText(intake: HandoverIntake, lines: HandoverLine[], seller: { name: string }): string {
  return buildHandoverText(intake, lines, seller, HANDOVER_INCLUDE_EMAIL);
}
