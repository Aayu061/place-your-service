import { getSupabaseClient } from '../../lib/supabase.js';
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { getIstTodayIso } from '../../utils/date.js';
import { logActivity } from '../audit.service.js';
import { mapSeller, type EssSellerDisclosure } from '../essSite.service.js';
import type { EssActor } from '../../middleware/essActor.js';
import type { SellerInput, SellerPatch, VerificationInput } from '../../validators/seller.validator.js';
import { actorKind } from './sellerUsers.service.js';
import { applySellerFilter, assertInScope, requireStaffScope, resolveSellerFilter, type SellerScope } from './scope.js';
import {
  addTwelveMonths,
  canTransition,
  clearsVerification,
  isReverifyOverdue,
  missingForActivation,
  type SellerRecord,
  type SellerStatus,
} from './sellerRules.js';

/**
 * S14 F2: seller records, verification and status. ESS staff manage outside sellers (no seller logins in R1).
 * Reads take a SellerScope from the session; a requested seller id only narrows it (scope.ts).
 */

const ENTITY = 'ESS_SELLER';

const COLUMNS: string =
  'id, seller_code, legal_name, trade_name, gstin, address, phone, email, grievance_officer_name, grievance_officer_email, ' +
  'grievance_officer_phone, return_policy, is_first_party, status, status_reason, agreement_accepted_on, verified_at, ' +
  'verified_by, verification, reverify_due_on, created_from_intake_id, created_at, updated_at';

/** Input field (camelCase) to column. */
export const FIELD_COLUMNS = {
  legalName: 'legal_name',
  tradeName: 'trade_name',
  gstin: 'gstin',
  address: 'address',
  phone: 'phone',
  email: 'email',
  grievanceOfficerName: 'grievance_officer_name',
  grievanceOfficerEmail: 'grievance_officer_email',
  grievanceOfficerPhone: 'grievance_officer_phone',
  returnPolicy: 'return_policy',
  agreementAcceptedOn: 'agreement_accepted_on',
} as const;
type FieldName = keyof typeof FIELD_COLUMNS;
/** The field names an ESS_SELLER_UPDATED (or change request) activity row may list. */
export const SELLER_FIELD_NAMES: readonly string[] = Object.keys(FIELD_COLUMNS);

export const FIELD_LABELS: Record<string, string> = {
  legalName: 'Legal name is required',
  address: 'Address is required',
  phone: 'Phone is required',
  email: 'Email is required',
  gstin: 'A valid GSTIN (format and state code) is required',
  grievanceOfficerName: 'Grievance officer name is required',
  grievanceContact: 'Grievance officer phone or email is required',
  returnPolicy: 'Return policy is required',
  agreementAcceptedOn: 'Agreement date is required (and cannot be in the future)',
  verification: 'Record the verification before activating',
};

export interface SellerAdminView extends EssSellerDisclosure {
  id: string;
  tradeName: string | null;
  status: SellerStatus;
  statusReason: string | null;
  verifiedAt: string | null;
  verifiedBy: string | null;
  verification: unknown | null;
  reverifyDueOn: string | null;
  reverifyOverdue: boolean;
  agreementAcceptedOn: string | null;
  /** Fields still missing before this seller can be ACTIVE (same names as validation errors). */
  missingForActivation: string[];
  createdFromIntakeId: string | null;
  productCounts: { live: number; pending: number };
}

export interface SellerWriteOptions {
  confirmDuplicateGstin?: boolean;
  fromIntakeId?: string;
}

/** What the admin form needs from a dealer request, and nothing else of it (no address, tracking code, ...). */
export interface SellerRequestPrefill {
  intakeId: string;
  intakeNumber: string;
  status: string;
  contact: { name: string; phone: string; email: string | null };
  message: string | null;
}

/** Request statuses that may still become a seller (spec F7; R12-4). */
const CONVERTIBLE_INTAKE_STATUSES = ['PENDING_REVIEW', 'APPROVED'];

const isAdmin = (actor: EssActor) => actor.roles.includes('ESS_ADMIN');

const issue = (field: string, message: string, code = 'required') => ({ field, message, code });

/** A database error becomes the right HTTP answer (never the raw database text). */
export function failDb(error: { code?: string; message?: string; details?: string }, action: string): never {
  const text = `${error.message ?? ''} ${error.details ?? ''}`;
  switch (error.code) {
    case '23505':
      if (text.includes('created_from_intake_id')) {
        throw new AppError(409, 'INTAKE_ALREADY_CONVERTED', 'A seller was already created from this request');
      }
      if (text.includes('seller_code')) {
        throw new AppError(409, 'DUPLICATE_SELLER_CODE', 'A seller with this code already exists');
      }
      throw new ConflictError(`Could not ${action}: it conflicts with an existing seller`);
    case '23514':
      if ((error.message ?? '').startsWith('sellers_guard:')) {
        throw new ConflictError('This change to the seller is not allowed');
      }
      throw new ValidationError(`Could not ${action}: a value is not allowed`);
    case '22P02':
    case '23502':
    case '22003':
      throw new ValidationError(`Could not ${action}: a value is missing or not valid`);
    case '40001':
    case '40P01':
      throw new AppError(409, 'RETRYABLE_CONFLICT', 'The seller was being changed at the same time. Please try again.');
    default:
      throw new Error(`Failed to ${action}: ${error.message ?? 'unknown error'}`);
  }
}

const sameValue = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);

class SellersService {
  /** Sellers in scope, with product counts. A requested seller id only narrows the scope. */
  async list(scope: SellerScope, requestedSellerId?: string | null): Promise<SellerAdminView[]> {
    const filter = resolveSellerFilter(scope, requestedSellerId);
    const q = applySellerFilter<any>(getSupabaseClient().from('sellers').select(COLUMNS), filter, 'id');
    if (q === null) return [];
    const { data, error } = await q.order('is_first_party', { ascending: false }).order('seller_code', { ascending: true });
    if (error) failDb(error, 'load sellers');
    const rows = (data ?? []) as unknown as SellerRecord[];
    if (rows.length === 0) return [];
    const counts = await this.countsFor(filter);
    return rows.map((r) => this.toView(r, counts.get(r.id as string)));
  }

  async get(scope: SellerScope, id: string): Promise<SellerAdminView> {
    const row = await this.load(scope, id);
    return this.view(row);
  }

  /**
   * The pre-fill for "Create seller" from a dealer request (ESS Admin; the route enforces the role). Same checks as
   * createFromRequest, in the same order. Returns only the contact and the typed message.
   */
  async getRequestPrefill(_actor: EssActor, intakeId: string): Promise<SellerRequestPrefill> {
    const intake = await this.checkRequestCanBecomeSeller(intakeId);
    return {
      intakeId: intake.id,
      intakeNumber: intake.intake_number,
      status: intake.status,
      contact: { name: intake.contact_name, phone: intake.contact_phone, email: intake.contact_email ?? null },
      message: intake.message ?? null,
    };
  }

  /** Create a PENDING_REVIEW seller from a dealer request. The request id comes only from the path. */
  async createFromRequest(
    actor: EssActor,
    scope: SellerScope,
    intakeId: string,
    input: SellerInput,
    opts: { confirmDuplicateGstin: boolean },
  ): Promise<SellerAdminView> {
    requireStaffScope(scope, 'add a seller');
    await this.checkRequestCanBecomeSeller(intakeId);
    return this.create(actor, scope, input, { confirmDuplicateGstin: opts.confirmDuplicateGstin, fromIntakeId: intakeId });
  }

  /** ESS staff only: a seller login (R2) can never add a seller. */
  async create(
    actor: EssActor,
    scope: SellerScope,
    input: SellerInput,
    opts: { confirmDuplicateGstin: boolean; fromIntakeId?: string },
  ): Promise<SellerAdminView> {
    requireStaffScope(scope, 'add a seller');
    if (input.gstin) await this.refuseUnconfirmedDuplicateGstin(input.gstin, null, opts.confirmDuplicateGstin);
    const row: Record<string, unknown> = {
      seller_code: input.sellerCode,
      status: 'PENDING_REVIEW',
      is_first_party: false,
      created_from_intake_id: opts.fromIntakeId ?? null,
    };
    const given: string[] = [];
    for (const [field, column] of Object.entries(FIELD_COLUMNS)) {
      const v = (input as Record<string, unknown>)[field];
      if (v !== undefined) {
        row[column] = v;
        given.push(field);
      }
    }
    const { data, error } = await getSupabaseClient().from('sellers').insert(row).select(COLUMNS).single();
    if (error || !data) failDb(error ?? {}, 'create the seller');
    const created = data as unknown as SellerRecord;
    await logActivity({
      actorProfileId: actor.profileId,
      action: 'ESS_SELLER_CREATED',
      entityType: ENTITY,
      entityId: created.id,
      details: { sellerCode: input.sellerCode, fields: given, fromIntakeId: opts.fromIntakeId ?? null },
    });
    return this.view(created);
  }

  async update(actor: EssActor, scope: SellerScope, id: string, patch: SellerPatch, opts: SellerWriteOptions = {}): Promise<SellerAdminView> {
    const cur = await this.load(scope, id);
    if (cur.status !== 'PENDING_REVIEW' && !isAdmin(actor)) {
      throw new ForbiddenError('Only an ESS Admin can edit a seller that is not pending review.');
    }

    const { updates, changed, identityChanged } = await this.prepareUpdate(cur, patch, opts);
    if (changed.length === 0) return this.view(cur);

    const saved = await this.save(cur, updates, 'update the seller');
    await logActivity({
      actorProfileId: actor.profileId,
      actorKind: actorKind(actor),
      sellerId: id,
      action: 'ESS_SELLER_UPDATED',
      entityType: ENTITY,
      entityId: id,
      details: { fields: changed, ...(identityChanged ? { reason: 'IDENTITY_CHANGED' } : {}) },
    });
    return this.view(saved);
  }

  /**
   * The rules of an edit, without writing: the columns to save, the fields that really change and whether the verification is
   * cleared. Refuses (422) an active seller left without a required detail and (409) an unconfirmed duplicate GSTIN.
   * Shared by update() and the change requests (R2.4).
   */
  async prepareUpdate(
    cur: SellerRecord,
    patch: SellerPatch,
    opts: SellerWriteOptions = {},
  ): Promise<{ updates: Record<string, unknown>; changed: FieldName[]; identityChanged: boolean }> {
    const updates: Record<string, unknown> = {};
    const changed: FieldName[] = [];
    for (const field of Object.keys(FIELD_COLUMNS) as FieldName[]) {
      const next = (patch as Record<string, unknown>)[field];
      if (next === undefined) continue;
      const column = FIELD_COLUMNS[field];
      if (!sameValue((cur as Record<string, unknown>)[column], next)) {
        updates[column] = next;
        changed.push(field);
      }
    }
    if (changed.length === 0) return { updates, changed, identityChanged: false };

    if (updates.gstin) await this.refuseUnconfirmedDuplicateGstin(updates.gstin as string, cur.id as string, Boolean(opts.confirmDuplicateGstin));

    // The first-party seller (ESS) is not verified like an outside seller, so identity edits leave it alone.
    const firstParty = cur.is_first_party === true;
    if (!firstParty && cur.status === 'ACTIVE') {
      const missing = missingForActivation({ ...cur, ...updates }).filter((f) => f !== 'verification');
      if (missing.length > 0) throw new ValidationError('An active seller must keep its required details', missing.map((f) => issue(f, FIELD_LABELS[f])));
    }

    const identityChanged = clearsVerification(cur, changed);
    if (identityChanged) {
      updates.verification = null;
      updates.verified_at = null;
      updates.verified_by = null;
      updates.reverify_due_on = cur.status === 'ACTIVE' || cur.status === 'SUSPENDED' ? getIstTodayIso() : null;
    }
    return { updates, changed, identityChanged };
  }

  /** ESS Admin records what they checked (GST portal, phone call). Sets the 12-month re-check date. */
  async recordVerification(actor: EssActor, scope: SellerScope, id: string, v: VerificationInput): Promise<SellerAdminView> {
    if (!isAdmin(actor)) throw new ForbiddenError('Only an ESS Admin can record a verification.');
    const cur = await this.load(scope, id);
    const checkedOn = v.checkedOn ?? getIstTodayIso();
    const now = new Date().toISOString();
    const reverifyDueOn = addTwelveMonths(checkedOn);
    const verification = {
      checkedOn,
      portalStatus: v.portalStatus,
      legalNameSeen: v.legalNameSeen,
      phoneConfirmedVia: v.phoneConfirmedVia,
      note: v.note ?? null,
      recordedBy: actor.profileId,
      recordedByName: actor.name,
      recordedAt: now,
    };
    const { data, error } = await getSupabaseClient()
      .from('sellers')
      .update({ verification, verified_at: now, verified_by: actor.profileId, reverify_due_on: reverifyDueOn, updated_at: now })
      .eq('id', id)
      .eq('updated_at', cur.updated_at as string)
      .select(COLUMNS)
      .maybeSingle();
    if (error) failDb(error, 'record the verification');
    if (!data) throw new AppError(409, 'RETRYABLE_CONFLICT', 'The seller was changed by someone else. Reload and try again.');
    await logActivity({
      actorProfileId: actor.profileId,
      action: 'ESS_SELLER_VERIFIED',
      entityType: ENTITY,
      entityId: id,
      details: { checkedOn, reverifyDueOn, replaced: cur.verified_at ?? null },
    });
    return this.view(data as unknown as SellerRecord);
  }

  /** Approve, reject, suspend, reactivate or reopen. ESS Admin only; ESS (first party) never changes status. */
  async changeStatus(actor: EssActor, scope: SellerScope, id: string, to: SellerStatus, reason: string | null): Promise<SellerAdminView> {
    if (!isAdmin(actor)) throw new ForbiddenError('Only an ESS Admin can change a seller\'s status.');
    const cur = await this.load(scope, id);
    const from = cur.status as SellerStatus;
    if (cur.is_first_party === true) throw new ConflictError('ESS is the first-party seller; its status cannot be changed.');
    if (!canTransition(from, to)) throw new ConflictError(`A seller cannot go from ${from} to ${to}.`);

    const cleanReason = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : null;
    if ((to === 'REJECTED' || to === 'SUSPENDED') && cleanReason === null) {
      throw new ValidationError('A reason is required', [issue('reason', 'A reason is required to reject or suspend a seller')]);
    }
    if (cleanReason !== null && cleanReason.length > 500) {
      throw new ValidationError('Request validation failed', [issue('reason', 'Reason is at most 500 characters', 'too_big')]);
    }
    if (to === 'ACTIVE') {
      const missing = missingForActivation(cur);
      if (missing.length > 0) {
        throw new ValidationError('The seller cannot be activated yet', missing.map((f) => issue(f, FIELD_LABELS[f])));
      }
    }

    const saved = await this.save(cur, { status: to, status_reason: cleanReason }, 'change the seller\'s status');
    await logActivity({
      actorProfileId: actor.profileId,
      actorKind: actorKind(actor),
      sellerId: id,
      action: 'ESS_SELLER_STATUS_CHANGED',
      entityType: ENTITY,
      entityId: id,
      details: { from, to, reason: cleanReason },
    });
    return this.view(saved);
  }

  /* ------------------------------------------------------------------ internals */

  /**
   * R12-4, in this order: unknown request 404; not a seller request 409; wrong status 409; a seller already made from
   * it 409 INTAKE_ALREADY_CONVERTED (the unique column decides a concurrent create, see failDb).
   */
  private async checkRequestCanBecomeSeller(intakeId: string) {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase
      .from('web_intakes')
      .select('id, intake_number, kind, status, contact_name, contact_phone, contact_email, message')
      .eq('id', intakeId)
      .maybeSingle();
    if (error) {
      if (error.code === '22P02') throw new NotFoundError('Request not found');
      failDb(error, 'load the request');
    }
    if (!data) throw new NotFoundError('Request not found');
    const intake = data as unknown as {
      id: string; intake_number: string; kind: string; status: string;
      contact_name: string; contact_phone: string; contact_email: string | null; message: string | null;
    };
    if (intake.kind !== 'SELLER_INTEREST') throw new ConflictError('This request is not a seller request.');
    if (!CONVERTIBLE_INTAKE_STATUSES.includes(intake.status)) throw new ConflictError('This request cannot become a seller.');
    const existing = await supabase.from('sellers').select('id').eq('created_from_intake_id', intakeId).limit(1);
    if (existing.error) failDb(existing.error, 'check the request');
    if (((existing.data ?? []) as unknown[]).length > 0) {
      throw new AppError(409, 'INTAKE_ALREADY_CONVERTED', 'A seller was already created from this request');
    }
    return intake;
  }

  /** One seller by id inside the scope: outside it (or unknown) is 404, never 403. */
  async load(scope: SellerScope, id: string): Promise<SellerRecord> {
    const filter = resolveSellerFilter(scope, id);
    const q = applySellerFilter<any>(getSupabaseClient().from('sellers').select(COLUMNS), filter, 'id');
    if (q === null) throw new NotFoundError('Seller not found');
    const { data, error } = await q.eq('id', id).maybeSingle();
    if (error) {
      if (error.code === '22P02') throw new NotFoundError('Seller not found');
      failDb(error, 'load the seller');
    }
    if (!data) throw new NotFoundError('Seller not found');
    const row = data as unknown as SellerRecord;
    assertInScope(scope, row.id as string);
    return row;
  }

  /**
   * Writes only if the row is still exactly as it was read (status and updated_at), so a change that landed after
   * the checks cannot be overwritten or bypassed. `updated_at` is passed back as read (never through Date).
   * No row matched: retryable 409, and the caller logs nothing.
   */
  private async save(cur: SellerRecord, updates: Record<string, unknown>, action: string): Promise<SellerRecord> {
    const { data, error } = await getSupabaseClient()
      .from('sellers')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('id', cur.id as string)
      .eq('status', cur.status as string)
      .eq('updated_at', cur.updated_at as string)
      .select(COLUMNS)
      .maybeSingle();
    if (error) failDb(error, action);
    if (!data) throw new AppError(409, 'RETRYABLE_CONFLICT', 'The seller was changed by someone else. Reload and try again.');
    return data as unknown as SellerRecord;
  }

  private async refuseUnconfirmedDuplicateGstin(gstin: string, exceptId: string | null, confirmed: boolean): Promise<void> {
    if (confirmed) return;
    let q = getSupabaseClient().from('sellers').select('id, seller_code').eq('gstin', gstin);
    if (exceptId) q = q.neq('id', exceptId);
    const { data, error } = await q;
    if (error) failDb(error, 'check the GSTIN');
    const others = (data ?? []) as Array<{ id: string; seller_code: string }>;
    if (others.length > 0) {
      throw new AppError(409, 'DUPLICATE_GSTIN', 'Another seller already has this GSTIN. Confirm to save it anyway.', {
        sellerCodes: others.map((o) => o.seller_code),
      });
    }
  }

  private async countsFor(filter: ReturnType<typeof resolveSellerFilter>): Promise<Map<string, { live: number; pending: number }>> {
    const supabase = getSupabaseClient();
    const products = applySellerFilter<any>(supabase.from('ess_products').select('seller_id').eq('is_published', true), filter);
    const revisions = applySellerFilter<any>(supabase.from('ess_product_revisions').select('seller_id').eq('status', 'SUBMITTED'), filter);
    const out = new Map<string, { live: number; pending: number }>();
    if (products === null || revisions === null) return out;
    const [p, r] = await Promise.all([products, revisions]);
    if (p.error) failDb(p.error, 'count products');
    if (r.error) failDb(r.error, 'count listing reviews');
    const bump = (sellerId: string, key: 'live' | 'pending') => {
      const c = out.get(sellerId) ?? { live: 0, pending: 0 };
      c[key] += 1;
      out.set(sellerId, c);
    };
    for (const x of (p.data ?? []) as Array<{ seller_id: string }>) bump(x.seller_id, 'live');
    for (const x of (r.data ?? []) as Array<{ seller_id: string }>) bump(x.seller_id, 'pending');
    return out;
  }

  private async view(row: SellerRecord): Promise<SellerAdminView> {
    const counts = await this.countsFor({ kind: 'ONE', sellerId: row.id as string });
    return this.toView(row, counts.get(row.id as string));
  }

  private toView(row: SellerRecord, counts?: { live: number; pending: number }): SellerAdminView {
    return {
      ...mapSeller(row),
      id: row.id as string,
      tradeName: row.trade_name ?? null,
      status: row.status as SellerStatus,
      statusReason: row.status_reason ?? null,
      verifiedAt: row.verified_at ?? null,
      verifiedBy: row.verified_by ?? null,
      verification: row.verification ?? null,
      reverifyDueOn: row.reverify_due_on ?? null,
      reverifyOverdue: isReverifyOverdue(row, getIstTodayIso()),
      agreementAcceptedOn: row.agreement_accepted_on ?? null,
      missingForActivation: missingForActivation(row),
      createdFromIntakeId: row.created_from_intake_id ?? null,
      productCounts: counts ?? { live: 0, pending: 0 },
    };
  }
}

export const sellersService = new SellersService();
