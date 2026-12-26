import { getSupabaseClient } from '../../lib/supabase.js';
import type { EssActor } from '../../middleware/essActor.js';
import type { SellerActor } from '../../middleware/sellerActor.js';
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import type { SellerChangeRequestBody, SellerPatch } from '../../validators/seller.validator.js';
import { logActivity } from '../audit.service.js';
import { applySellerFilter, requireStaffScope, resolveSellerFilter, type SellerScope } from './scope.js';
import { clearsVerification, missingForActivation, type SellerRecord, type SellerStatus } from './sellerRules.js';
import { actorKind } from './sellerUsers.service.js';
import { FIELD_COLUMNS, FIELD_LABELS, failDb, sellersService } from './sellers.service.js';

/**
 * S14 R2.4: a seller's company details and what its OWNER asks ESS to change. Nothing on the seller changes until ESS Admin
 * applies a request. `payload` and `base` are kept with the CHANGE_FIELDS names as keys: the asked values, and the values as
 * they were (null when empty). On the seller's side only these ten columns of the seller are read, and the reviewer of a
 * request never is.
 */

export const CHANGE_FIELDS = [
  'legalName', 'tradeName', 'gstin', 'address', 'phone', 'email', 'grievanceOfficerName', 'grievanceOfficerEmail',
  'grievanceOfficerPhone', 'returnPolicy',
] as const;
export type ChangeField = (typeof CHANGE_FIELDS)[number];

export interface ChangeRequestView {
  id: string;
  status: 'PENDING' | 'APPLIED' | 'REJECTED';
  changes: Array<{ field: ChangeField; from: string | null; to: string | null }>;
  at: string;
  decidedAt: string | null;
  reason: string | null;
}

/** A request as ESS Admin sees it: whose it is, what each field holds now and whether applying clears the verification. */
export interface StaffChangeRequestView extends Omit<ChangeRequestView, 'changes'> {
  changes: Array<ChangeRequestView['changes'][number] & { current: string | null }>;
  seller: { id: string; code: string; name: string; status: SellerStatus };
  clearsVerification: boolean;
}

export const CHANGE_REQUEST_PAGE_SIZE = 20;

const TABLE = 'seller_change_requests';
const ENTITY = 'ESS_SELLER_CHANGE_REQUEST';
const COLUMNS = 'id, status, payload, base, created_at, reviewed_at, reason';
const SELLER_COLUMNS: string = CHANGE_FIELDS.map((f) => FIELD_COLUMNS[f]).join(', ');
const ALREADY_WAITING = 'You already have a request waiting for ESS.';
const STAFF_COLUMNS = `seller_id, ${COLUMNS}`;
const STAFF_SELLER_COLUMNS: string = `id, seller_code, status, is_first_party, verification, ${SELLER_COLUMNS}`;
const NOT_FOUND = 'Change request not found';
const ALREADY_DECIDED = 'This request was already decided.';
const CHANGED_SINCE = 'These details changed after the request was sent. Reject it and ask the seller to send a new one.';

type Values = Partial<Record<ChangeField, string | null>>;

/** A browser sends a multi-line value with \r\n: the same text as with \n, so it is compared and kept with \n. */
const lf = (v: string | null | undefined): string | null => v?.replace(/\r\n/g, '\n') ?? null;

function fail(action: string, error: { message?: string }): never {
  throw new Error(`Failed to ${action}: ${error.message ?? 'unknown error'}`);
}

const toView = (r: any): ChangeRequestView => ({
  id: r.id,
  status: r.status,
  changes: CHANGE_FIELDS.filter((f) => f in r.payload).map((f) => ({ field: f, from: r.base[f] ?? null, to: r.payload[f] ?? null })),
  at: r.created_at,
  decidedAt: r.reviewed_at ?? null,
  reason: r.reason ?? null,
});

const issue = (field: string, message: string) => ({ field: `changes.${field}`, message, code: 'required' });

/** The ten details of a sellers row, null when empty. */
const details = (row: SellerRecord): Record<ChangeField, string | null> =>
  Object.fromEntries(
    CHANGE_FIELDS.map((f) => [f, lf((row as Record<string, string | null>)[FIELD_COLUMNS[f]] || null)]),
  ) as Record<ChangeField, string | null>;

function requireAdmin(actor: EssActor, scope: SellerScope): void {
  requireStaffScope(scope, 'decide change requests');
  if (!actor.roles.includes('ESS_ADMIN')) throw new ForbiddenError('Only an ESS Admin can decide change requests.');
}

/** apply_seller_change_request refuses with SQLSTATE P0001 and "CODE: detail"; anything else is a table's own error. */
function failApply(error: { code?: string; message?: string; details?: string }): never {
  const code = error.code === 'P0001' ? /^([A-Z_]+):/.exec(error.message ?? '')?.[1] : undefined;
  if (code === 'REQUEST_NOT_FOUND') throw new NotFoundError(NOT_FOUND);
  if (code === 'NOT_PENDING') throw new ConflictError(ALREADY_DECIDED);
  if (code === 'SELLER_CHANGED') throw new AppError(409, 'RETRYABLE_CONFLICT', 'The seller was changed by someone else. Reload and try again.');
  failDb(error, 'apply the change request');
}

class SellerChangeRequestsService {
  async getCompany(actor: SellerActor): Promise<{ company: Record<ChangeField, string | null>; canRequest: boolean; pending: ChangeRequestView | null }> {
    const [row, pending] = await Promise.all([this.sellerRow(actor.sellerId), this.pendingOf(actor.sellerId)]);
    return {
      company: details(row),
      canRequest: actor.role === 'OWNER' && actor.sellerStatus === 'ACTIVE' && pending === null,
      pending,
    };
  }

  /** Newest first, CHANGE_REQUEST_PAGE_SIZE a page (page 1 = newest). */
  async listChangeRequests(scope: SellerScope, page: number): Promise<{ requests: ChangeRequestView[]; page: number; hasMore: boolean }> {
    let q: any = getSupabaseClient().from(TABLE).select(COLUMNS);
    q = applySellerFilter<any>(q, resolveSellerFilter(scope));
    if (q === null) return { requests: [], page, hasMore: false };
    const from = (page - 1) * CHANGE_REQUEST_PAGE_SIZE;
    const { data, error } = await q
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + CHANGE_REQUEST_PAGE_SIZE);
    if (error) fail('load your requests', error);
    const rows = (data ?? []) as any[];
    return { requests: rows.slice(0, CHANGE_REQUEST_PAGE_SIZE).map(toView), page, hasMore: rows.length > CHANGE_REQUEST_PAGE_SIZE };
  }

  /**
   * Stores the fields that differ from today's values. A GSTIN another seller has is accepted without saying so (ESS sees it
   * when it decides). The route lets only the OWNER of an ACTIVE seller through.
   */
  async createChangeRequest(actor: SellerActor, changes: SellerChangeRequestBody['changes']): Promise<ChangeRequestView> {
    const row = await this.sellerRow(actor.sellerId);
    if (await this.pendingOf(actor.sellerId)) throw new ConflictError(ALREADY_WAITING);

    const current = details(row);
    const payload: Values = {};
    const base: Values = {};
    const after: Record<string, unknown> = { ...row };
    for (const field of CHANGE_FIELDS) {
      if (changes[field] === undefined) continue;
      const next = lf(changes[field]);
      if (next === current[field]) continue;
      payload[field] = next;
      base[field] = current[field];
      after[FIELD_COLUMNS[field]] = next;
    }
    const fields = Object.keys(payload);
    if (fields.length === 0) throw new ValidationError('Change at least one detail.');

    // Only what this request would newly leave empty: a gap that is already there does not block other changes.
    const already = new Set(missingForActivation(row));
    // A GSTIN that is there but not valid already counts as missing, so emptying it is asked about on its own.
    const emptied = missingForActivation(after as SellerRecord).filter(
      (f) => !already.has(f) || (payload[f as ChangeField] === null && current[f as ChangeField] !== null),
    );
    if (emptied.length > 0) {
      throw new ValidationError(
        'An active seller must keep its required details',
        emptied.map((f) => issue(f === 'grievanceContact' ? 'grievanceOfficerPhone' : f, FIELD_LABELS[f])),
      );
    }

    const { data, error } = await getSupabaseClient()
      .from(TABLE)
      .insert({ seller_id: actor.sellerId, requested_by: actor.profileId, payload, base })
      .select(COLUMNS)
      .single();
    // one PENDING request per seller (uq_seller_change_requests_one_pending): the other one came first
    if (error?.code === '23505') throw new ConflictError(ALREADY_WAITING);
    if (error || !data) fail('send your request', error ?? {});
    const view = toView(data);
    await logActivity({
      actorProfileId: actor.profileId,
      actorKind: 'SELLER',
      sellerId: actor.sellerId,
      action: 'SELLER_CHANGE_REQUESTED',
      entityType: ENTITY,
      entityId: view.id,
      details: { fields },
    });
    return view;
  }

  /** ESS Admin: open requests (newest sent first) or decided ones (latest decision first) of every seller, CHANGE_REQUEST_PAGE_SIZE a page. */
  async listForStaff(
    actor: EssActor,
    scope: SellerScope,
    status: 'PENDING' | 'DECIDED',
    page: number,
  ): Promise<{ requests: StaffChangeRequestView[]; page: number; hasMore: boolean }> {
    requireAdmin(actor, scope);
    const from = (page - 1) * CHANGE_REQUEST_PAGE_SIZE;
    const { data, error } = await getSupabaseClient()
      .from(TABLE)
      .select(STAFF_COLUMNS)
      .in('status', status === 'PENDING' ? ['PENDING'] : ['APPLIED', 'REJECTED'])
      .order(status === 'PENDING' ? 'created_at' : 'reviewed_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + CHANGE_REQUEST_PAGE_SIZE);
    if (error) fail('load the change requests', error);
    const rows = (data ?? []) as any[];
    return {
      requests: await this.staffViews(rows.slice(0, CHANGE_REQUEST_PAGE_SIZE)),
      page,
      hasMore: rows.length > CHANGE_REQUEST_PAGE_SIZE,
    };
  }

  /**
   * ESS Admin accepts a request. A field ESS changed meanwhile (neither as it was nor as asked) refuses the whole request;
   * the rules of a staff edit decide the rest, and one database function writes the seller and the request together, only if
   * the seller is still as read here.
   */
  async apply(
    actor: EssActor,
    scope: SellerScope,
    id: string,
    opts: { confirmDuplicateGstin: boolean },
  ): Promise<StaffChangeRequestView> {
    requireAdmin(actor, scope);
    const request = await this.pendingRequest(id);
    const seller = await sellersService.load(scope, request.seller_id);
    const current = details(seller);
    const patch: Values = {};
    for (const field of CHANGE_FIELDS) {
      if (!(field in request.payload)) continue;
      const asked = lf(request.payload[field]);
      if (current[field] === asked) continue;
      if (current[field] !== lf(request.base[field])) throw new ConflictError(CHANGED_SINCE);
      patch[field] = asked;
    }
    const { updates, changed, identityChanged } = await sellersService.prepareUpdate(seller, patch as SellerPatch, opts);
    const { error } = await getSupabaseClient().rpc('apply_seller_change_request', {
      p_request: id,
      p_actor: actor.profileId,
      p_seller_updated_at: seller.updated_at,
      p_updates: updates,
    });
    if (error) failApply(error);
    // nothing to change (the seller already has every value): the request row alone records the decision
    if (changed.length > 0) {
      await logActivity({
        actorProfileId: actor.profileId,
        actorKind: actorKind(actor),
        sellerId: request.seller_id,
        action: 'ESS_SELLER_UPDATED',
        entityType: 'ESS_SELLER',
        entityId: request.seller_id,
        details: { fields: changed, ...(identityChanged ? { reason: 'IDENTITY_CHANGED' } : {}) },
      });
    }
    return this.staffView(id);
  }

  /** ESS Admin refuses a request; the seller sees the reason. */
  async reject(actor: EssActor, scope: SellerScope, id: string, reason: string): Promise<StaffChangeRequestView> {
    requireAdmin(actor, scope);
    await this.pendingRequest(id);
    const { data, error } = await getSupabaseClient()
      .from(TABLE)
      .update({ status: 'REJECTED', reviewed_by: actor.profileId, reviewed_at: new Date().toISOString(), reason })
      .eq('id', id)
      .eq('status', 'PENDING')
      .select(STAFF_COLUMNS)
      .maybeSingle();
    if (error) failDb(error, 'reject the change request');
    // someone decided it after the read above
    if (!data) throw new ConflictError(ALREADY_DECIDED);
    const row = data as any;
    await logActivity({
      actorProfileId: actor.profileId,
      actorKind: actorKind(actor),
      sellerId: row.seller_id,
      action: 'SELLER_CHANGE_REJECTED',
      entityType: ENTITY,
      entityId: id,
      details: { fields: CHANGE_FIELDS.filter((f) => f in row.payload) },
    });
    const [view] = await this.staffViews([row]);
    return view;
  }

  private async requestRow(id: string): Promise<any> {
    const { data, error } = await getSupabaseClient().from(TABLE).select(STAFF_COLUMNS).eq('id', id).maybeSingle();
    if (error) fail('load the change request', error);
    if (!data) throw new NotFoundError(NOT_FOUND);
    return data;
  }

  private async pendingRequest(id: string): Promise<{ seller_id: string; payload: Values; base: Values }> {
    const row = await this.requestRow(id);
    if (row.status !== 'PENDING') throw new ConflictError(ALREADY_DECIDED);
    return row;
  }

  private async staffView(id: string): Promise<StaffChangeRequestView> {
    const [view] = await this.staffViews([await this.requestRow(id)]);
    return view;
  }

  /** Adds each request's seller and today's values. A decided request clears nothing any more. */
  private async staffViews(rows: any[]): Promise<StaffChangeRequestView[]> {
    if (rows.length === 0) return [];
    const ids = [...new Set(rows.map((r) => r.seller_id as string))];
    const { data, error } = await getSupabaseClient().from('sellers').select(STAFF_SELLER_COLUMNS).in('id', ids);
    if (error) fail('load the sellers', error);
    const sellers = new Map(((data ?? []) as unknown as SellerRecord[]).map((s) => [s.id as string, s]));
    return rows.map((r) => {
      const seller = sellers.get(r.seller_id)!;
      const current = details(seller);
      const view = toView(r);
      const changes = view.changes.map((c) => ({ ...c, current: current[c.field] }));
      return {
        ...view,
        changes,
        seller: {
          id: seller.id as string,
          code: seller.seller_code as string,
          name: (seller.trade_name || seller.legal_name) as string,
          status: seller.status as SellerStatus,
        },
        clearsVerification:
          view.status === 'PENDING' && clearsVerification(seller, changes.filter((c) => c.current !== lf(c.to)).map((c) => c.field)),
      };
    });
  }

  private async sellerRow(sellerId: string): Promise<SellerRecord> {
    const { data, error } = await getSupabaseClient().from('sellers').select(SELLER_COLUMNS).eq('id', sellerId).single();
    if (error || !data) fail('load your company details', error ?? {});
    return data as unknown as SellerRecord;
  }

  private async pendingOf(sellerId: string): Promise<ChangeRequestView | null> {
    const { data, error } = await getSupabaseClient().from(TABLE).select(COLUMNS).eq('seller_id', sellerId).eq('status', 'PENDING').maybeSingle();
    if (error) fail('load your requests', error);
    return data ? toView(data) : null;
  }
}

export const sellerChangeRequestsService = new SellerChangeRequestsService();
