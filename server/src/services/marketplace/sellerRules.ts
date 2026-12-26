import { decodeGstin } from '../../utils/gstinDecoder.js';
import { getIstTodayIso } from '../../utils/date.js';

/**
 * S14 F2: the seller rules, kept apart from the database so they can be tested on their own.
 * The service (sellers.service.ts) applies them; the Zod schemas (seller.validator.ts) reuse `normalizeGstin`.
 */

export type SellerStatus = 'PENDING_REVIEW' | 'ACTIVE' | 'SUSPENDED' | 'REJECTED';

export const SELLER_STATUSES: readonly SellerStatus[] = ['PENDING_REVIEW', 'ACTIVE', 'SUSPENDED', 'REJECTED'];

/** Allowed status changes. Anything not listed is refused. */
export const SELLER_TRANSITIONS: Record<SellerStatus, SellerStatus[]> = {
  PENDING_REVIEW: ['ACTIVE', 'REJECTED'],
  ACTIVE: ['SUSPENDED'],
  SUSPENDED: ['ACTIVE'],
  REJECTED: ['PENDING_REVIEW'],
};

export function canTransition(from: SellerStatus, to: SellerStatus): boolean {
  return SELLER_TRANSITIONS[from]?.includes(to) ?? false;
}

/** Changing any of these on a seller clears the verification (it described the old values). */
export const IDENTITY_FIELDS = ['legalName', 'gstin', 'address'] as const;

/**
 * Whether saving these changed fields (named as in IDENTITY_FIELDS) clears the verification. The first-party seller (ESS) is
 * not verified like an outside seller, so identity edits leave it alone.
 */
export function clearsVerification(cur: SellerRecord, changed: readonly string[]): boolean {
  return (
    cur.is_first_party !== true &&
    IDENTITY_FIELDS.some((f) => changed.includes(f)) &&
    (cur.status === 'ACTIVE' || cur.status === 'SUSPENDED' || cur.verification != null)
  );
}

/** The `sellers` row, as the database returns it (snake_case). Every field is optional so partial rows work in tests. */
export interface SellerRecord {
  id?: string;
  seller_code?: string;
  legal_name?: string | null;
  trade_name?: string | null;
  gstin?: string | null;
  address?: string | null;
  phone?: string | null;
  email?: string | null;
  grievance_officer_name?: string | null;
  grievance_officer_email?: string | null;
  grievance_officer_phone?: string | null;
  return_policy?: string | null;
  is_first_party?: boolean | null;
  status?: string;
  status_reason?: string | null;
  agreement_accepted_on?: string | null;
  verified_at?: string | null;
  verified_by?: string | null;
  verification?: unknown;
  reverify_due_on?: string | null;
  created_from_intake_id?: string | null;
  created_at?: string;
  updated_at?: string;
}

/** Trim + upper-case. Format and state code are checked by `isValidGstin`. */
export function normalizeGstin(raw: string): string {
  return raw.trim().toUpperCase();
}

/** 15 characters in the GSTIN pattern with a real state code. 99 (Central Govt) and unknown codes are refused. */
export function isValidGstin(raw: string): boolean {
  const info = decodeGstin(normalizeGstin(raw));
  if (!info.isValid) return false;
  const stateCode = info.gstin.slice(0, 2);
  return stateCode !== '99' && info.state !== 'Unknown State';
}

const present = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

const isIsoDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

/**
 * Fields still missing before a seller may be ACTIVE, named as the admin form names them (camelCase), in form order.
 * `grievanceContact` is met by a grievance email OR phone. The agreement date may not be in the future.
 */
export function missingForActivation(s: SellerRecord, today: string = getIstTodayIso()): string[] {
  const missing: string[] = [];
  if (!present(s.legal_name)) missing.push('legalName');
  if (!present(s.address)) missing.push('address');
  if (!present(s.phone)) missing.push('phone');
  if (!present(s.email)) missing.push('email');
  if (!present(s.gstin) || !isValidGstin(s.gstin as string)) missing.push('gstin');
  if (!present(s.grievance_officer_name)) missing.push('grievanceOfficerName');
  if (!present(s.grievance_officer_email) && !present(s.grievance_officer_phone)) missing.push('grievanceContact');
  if (!present(s.return_policy)) missing.push('returnPolicy');
  if (!isIsoDate(s.agreement_accepted_on) || s.agreement_accepted_on > today) missing.push('agreementAcceptedOn');
  if (s.verification === null || s.verification === undefined) missing.push('verification');
  return missing;
}

/**
 * Re-check is overdue the day after `reverify_due_on`. A seller whose verification was cleared (identity edit)
 * is overdue from the due day itself. Overdue sellers are flagged, never auto-suspended.
 */
export function isReverifyOverdue(s: SellerRecord, today: string): boolean {
  if (!isIsoDate(s.reverify_due_on)) return false;
  return today > s.reverify_due_on || (s.verification === null && today >= s.reverify_due_on);
}

/** `date` plus 12 months (YYYY-MM-DD). 29 Feb becomes 28 Feb in a non-leap year. */
export function addTwelveMonths(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const target = y + 1;
  const lastDay = new Date(Date.UTC(target, m, 0)).getUTCDate();
  const day = Math.min(d, lastDay);
  return `${String(target).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
