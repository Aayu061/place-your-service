import { getSupabaseClient } from '../../lib/supabase.js';
import type { SellerActor } from '../../middleware/sellerActor.js';
import { ConflictError, ValidationError } from '../../utils/errors.js';
import type { SellerChangeRequestBody } from '../../validators/seller.validator.js';
import { logActivity } from '../audit.service.js';
import { applySellerFilter, resolveSellerFilter, type SellerScope } from './scope.js';
import { missingForActivation, type SellerRecord } from './sellerRules.js';
import { FIELD_COLUMNS, FIELD_LABELS } from './sellers.service.js';

/**
 * S14 R2.4: a seller's company details and what its OWNER asks ESS to change. Nothing on the seller changes here; ESS Admin
 * decides. `payload` and `base` are kept with the CHANGE_FIELDS names as keys: the asked values, and the values as they were
 * (null when empty). Only these ten columns of the seller are ever read, and the reviewer of a request never is.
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

export const CHANGE_REQUEST_PAGE_SIZE = 20;

const TABLE = 'seller_change_requests';
const ENTITY = 'ESS_SELLER_CHANGE_REQUEST';
const COLUMNS = 'id, status, payload, base, created_at, reviewed_at, reason';
const SELLER_COLUMNS: string = CHANGE_FIELDS.map((f) => FIELD_COLUMNS[f]).join(', ');
const ALREADY_WAITING = 'You already have a request waiting for ESS.';

type Values = Partial<Record<ChangeField, string | null>>;

/** A browser sends a multi-line value with \r\n: the same text as with \n, so it is compared and kept with \n. */
const lf = (v: string | null): string | null => v?.replace(/\r\n/g, '\n') ?? null;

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

class SellerChangeRequestsService {
  async getCompany(actor: SellerActor): Promise<{ company: Record<ChangeField, string | null>; canRequest: boolean; pending: ChangeRequestView | null }> {
    const [row, pending] = await Promise.all([this.sellerRow(actor.sellerId), this.pendingOf(actor.sellerId)]);
    return {
      company: this.details(row),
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

    const current = this.details(row);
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

  private details(row: SellerRecord): Record<ChangeField, string | null> {
    return Object.fromEntries(
      CHANGE_FIELDS.map((f) => [f, lf((row as Record<string, string | null>)[FIELD_COLUMNS[f]] || null)]),
    ) as Record<ChangeField, string | null>;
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
