import { randomBytes } from 'node:crypto';
import { getSupabaseClient } from '../../lib/supabase.js';
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { logger } from '../../utils/logger.js';
import { logActivity } from '../audit.service.js';
import { slugify } from '../essAdmin.service.js';
import type { EssActor } from '../../middleware/essActor.js';
import type { SellerActor } from '../../middleware/sellerActor.js';
import { listingDraftSchema, submitIssues, type ListingPayload, type PhotoOwner } from '../../validators/listing.validator.js';
import { takenDownBy } from './takenDown.js';
import { photoProblem } from './listingPhotos.js';
import { actorKind } from './sellerUsers.service.js';
import { LISTING_APPROVAL_FIELDS, LISTING_COLUMN, type ListingApprovalField, type ListingField } from './listingFields.js';
import { applySellerFilter, assertInScope, resolveSellerFilter, staffScope, type SellerScope } from './scope.js';

/**
 * S14 F3: listing drafts, submission, approval and history.
 *
 * A listing change reaches `ess_products` only through the approve function in the database (one transaction). Stock,
 * take-down / put-back and display order apply at once, never through a revision. Reads take a SellerScope from the
 * session; a requested seller id only narrows it (scope.ts). `updated_at`, `base_updated_at` and `expectedUpdatedAt`
 * are handled as the exact strings the database returned: never parsed or re-formatted.
 *
 * S14 R2.2: the writes take a ListingActor, ESS staff or a seller user. Only a draft's authoring side may edit, submit or
 * withdraw it (`created_by` is attribution only); a take-down remembers who did it, and a seller cannot put back what
 * ESS took down; seller-scope answers name ESS staff only as "ESS team". approve, reject and setDisplayOrder stay staff
 * only: they take an EssActor (listings.actor.typecheck.ts locks that at compile time).
 */

const ENTITY = 'ESS_PRODUCT';
const REVISIONS = 'ess_product_revisions';

export type RevisionStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN';
export type RevisionKind = 'NEW' | 'CHANGE';
export type LiveListing = Partial<Record<ListingApprovalField, unknown>> & { stock: number; isPublished: boolean };
export type AuthorKind = 'STAFF' | 'SELLER';

/** Who acts on a listing: an ESS staff person or a user of a seller (the seller id always from the session). */
export type ListingActor = { kind: 'STAFF'; staff: EssActor } | { kind: 'SELLER'; seller: SellerActor };

export function staffListingActor(a: EssActor): ListingActor {
  return { kind: 'STAFF', staff: a };
}

export function sellerListingActor(a: SellerActor): ListingActor {
  return { kind: 'SELLER', seller: a };
}

/** One live product as the seller's product list shows it. */
export interface ProductSummary {
  productId: string;
  name: string | null;
  price: number | null;
  stock: number;
  isPublished: boolean;
  takenDownBy: AuthorKind | null;
  openRevision: { id: string; status: 'DRAFT' | 'SUBMITTED'; authorKind: AuthorKind } | null;
  /** The latest review of the product, if it was a rejection (a later approval clears it). */
  lastRejection: { reason: string | null; at: string } | null;
  /** The latest review of the product, if ESS closed the seller's unsent draft (R2.2b). */
  lastClosed: { id: string; reason: string | null; at: string } | null;
}

export interface RevisionView {
  id: string;
  productId: string;
  sellerId: string;
  sellerName: string | null;
  kind: RevisionKind;
  status: RevisionStatus;
  /** Which side wrote the draft: only that side may edit, submit or withdraw it. */
  authorKind: AuthorKind;
  /** The proposed values ("after"): only the fields this draft changes (all given fields for a NEW listing). */
  payload: ListingPayload;
  /** APPROVED: what the live listing had for the payload's fields. Open CHANGE: the live values now. Otherwise null. */
  before: Record<string, unknown> | null;
  /** The live listing as it is now; null while the product does not exist yet. */
  live: LiveListing | null;
  createdBy: string;
  createdByName: string | null;
  submittedAt: string | null;
  submittedBy: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
  reviewedByName: string | null;
  reviewReason: string | null;
  /** WITHDRAWN by ESS (a seller's unsent draft closed with a reason), not by its author. */
  closedByEss: boolean;
  createdAt: string;
  updatedAt: string;
  baseUpdatedAt: string | null;
}

interface RevisionRow {
  id: string;
  product_id: string;
  seller_id: string;
  kind: RevisionKind;
  payload: ListingPayload;
  status: RevisionStatus;
  base_updated_at: string | null;
  before: Record<string, unknown> | null;
  author_kind: AuthorKind;
  created_by: string;
  submitted_at: string | null;
  submitted_by: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
  review_reason: string | null;
  created_at: string;
  updated_at: string;
}

const REV_COLUMNS =
  'id, product_id, seller_id, kind, payload, status, base_updated_at, before, author_kind, created_by, submitted_at, submitted_by, ' +
  'reviewed_at, reviewed_by, review_reason, created_at, updated_at';

const LIVE_COLUMNS = [
  'id',
  'seller_id',
  'updated_at',
  ...([...LISTING_APPROVAL_FIELDS, 'stock', 'isPublished', 'displayOrder'] as ListingField[]).map((f) => LISTING_COLUMN[f]),
  'in_stock',
  'taken_down_by_kind',
].join(', ');

const isAdmin = (actor: EssActor) => actor.roles.includes('ESS_ADMIN');

/** What a seller sees instead of an ESS staff person's name. */
export const ESS_TEAM_NAME = 'ESS team';
const STAFF_DRAFT_TEXT = 'ESS is preparing a change to this listing.';
const SELLER_DRAFT_TEXT = 'This draft belongs to the seller. Approve or reject it.';

const profileOf = (actor: ListingActor) => (actor.kind === 'STAFF' ? actor.staff.profileId : actor.seller.profileId);
/** author_kind is NOT NULL DEFAULT 'STAFF' in the database; anything but SELLER is the staff side. */
const sideOf = (row: { author_kind?: string | null }): AuthorKind => (row.author_kind === 'SELLER' ? 'SELLER' : 'STAFF');

/**
 * A seller acts only inside its own session scope. The routes build both from the same session; this refuses a mismatch
 * (another seller's scope, or the staff scope) before anything is read.
 */
function checkActorScope(actor: ListingActor, scope: SellerScope): void {
  if (actor.kind === 'SELLER' && (scope.kind !== 'SELLER' || scope.sellerId !== actor.seller.sellerId)) {
    throw new ForbiddenError('This account has no access to the seller area.');
  }
}

/** Only the authoring side may edit, submit or withdraw a draft; the text says who holds it. */
function requireAuthorSide(actor: ListingActor, row: { author_kind?: string | null }): void {
  if (sideOf(row) === actor.kind) return;
  throw new ConflictError(actor.kind === 'SELLER' ? STAFF_DRAFT_TEXT : SELLER_DRAFT_TEXT);
}

/** A database error becomes the right HTTP answer; unknown errors become a plain 500 (the text is not shown to the caller). */
function failDb(error: { code?: string; message?: string; details?: string }, action: string): never {
  const text = `${error.message ?? ''} ${error.details ?? ''}`;
  switch (error.code) {
    case '23505':
      if (text.includes('uq_revisions_one_open')) throw new ConflictError('This product already has an open draft');
      throw new ConflictError(`Could not ${action}: it conflicts with an existing record`);
    case '23514':
      if ((error.message ?? '').startsWith('ess_product_revisions:')) throw new ConflictError('This listing is not waiting for review');
      throw new ValidationError(`Could not ${action}: a value is not allowed`);
    case '22P02':
    case '23502':
    case '22003':
      throw new ValidationError(`Could not ${action}: a value is missing or not valid`);
    case '40001':
    case '40P01':
      throw new AppError(409, 'RETRYABLE_CONFLICT', 'The listing was being changed at the same time. Please try again.');
    default:
      throw new Error(`Failed to ${action}: ${error.message ?? 'unknown error'}`);
  }
}

/** The approve / reject functions refuse with SQLSTATE P0001 and a message "CODE: detail". */
function failRpc(error: { code?: string; message?: string; details?: string }, action: string): never {
  const m = error.code === 'P0001' ? /^([A-Z_]+):\s*(.*)$/s.exec(error.message ?? '') : null;
  const detail = m?.[2]?.trim() ?? '';
  switch (m?.[1]) {
    case 'REVISION_NOT_FOUND':
      throw new NotFoundError('Listing not found');
    case 'NOT_SUBMITTED':
      throw new ConflictError('This listing is not waiting for review', { reason: 'NOT_SUBMITTED' });
    case 'STALE_REVISION':
      throw new ConflictError('This listing changed, review it again', { reason: 'STALE_REVISION' });
    case 'LIVE_CHANGED':
      throw new ConflictError('The live product changed since this draft was made, review it again', { reason: 'LIVE_CHANGED' });
    case 'PRODUCT_EXISTS':
      throw new ConflictError('A product with this id already exists', { reason: 'PRODUCT_EXISTS' });
    case 'PRODUCT_MISSING':
      throw new ConflictError('The live product no longer exists', { reason: 'PRODUCT_MISSING' });
    case 'SELLER_MISMATCH':
      throw new ConflictError('This listing belongs to another seller', { reason: 'SELLER_MISMATCH' });
    case 'SELLER_NOT_ACTIVE':
      throw new ConflictError('This seller is not active', { reason: 'SELLER_NOT_ACTIVE' });
    case 'REASON_REQUIRED':
      throw new ValidationError('A reason is required', [{ field: 'reason', message: 'A reason is required', code: 'required' }]);
    case 'INVALID_PAYLOAD':
      throw new ValidationError(detail || 'The listing is not valid');
    default:
      failDb(error, action);
  }
}

/** The payload as a draft may hold it: strict, so no field outside the 21 approval fields gets through. */
function cleanPayload(raw: unknown): ListingPayload {
  const parsed = listingDraftSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError(
      'Request validation failed',
      parsed.error.issues.map((i) => ({ field: ['payload', ...i.path].join('.'), message: i.message, code: i.code })),
    );
  }
  return parsed.data;
}

const requireChange = (payload: ListingPayload) => {
  if (Object.keys(payload).length === 0) {
    throw new ValidationError('Request validation failed', [{ field: 'payload', message: 'Change at least one field', code: 'required' }]);
  }
};

/** The live row as camelCase, one key per column the database function writes (same shape as its `before`). */
function liveListing(row: Record<string, any>): LiveListing {
  const out: Record<string, unknown> = {};
  for (const f of LISTING_APPROVAL_FIELDS) out[f] = row[LISTING_COLUMN[f]] ?? null;
  out.stock = Number(row.stock ?? 0);
  out.isPublished = row.is_published !== false;
  return out as LiveListing;
}

function pick(live: LiveListing, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((k) => [k, (live as Record<string, unknown>)[k] ?? null]));
}

/** Listing revisions per page (the ESS admin Listings screen and the seller's new listings). */
export const REVISION_PAGE_SIZE = 100;
/** Products per page of the seller's product list. */
export const PRODUCT_PAGE_SIZE = 50;
/** Rows read at a time where every row is needed: PostgREST returns at most 1000 and does not say it cut the rest. */
const READ_CHUNK = 1000;
const SUMMARY_COLUMNS = 'id, seller_id, name, price, stock, is_published, taken_down_by_kind';
const pageOf = (page?: number) => (Number.isInteger(page) && (page as number) > 0 ? (page as number) : 0);

/** WITHDRAWN with a reviewer: ESS closed it. A withdrawal by the author has no reviewer. */
const closedByEss = (row: { status: string; reviewed_at?: string | null }) => row.status === 'WITHDRAWN' && typeof row.reviewed_at === 'string';

class ListingsService {
  /**
   * Revisions in scope, newest first, REVISION_PAGE_SIZE per page (page 0 = newest). `hasMore` says whether an older
   * page exists, so nothing is cut off silently (the list used to stop at 500). A requested seller id only narrows the scope.
   */
  async listRevisions(
    scope: SellerScope,
    filter: { status?: RevisionStatus; requestedSellerId?: string; page?: number; newNotLive?: boolean } = {},
  ): Promise<{ revisions: RevisionView[]; page: number; hasMore: boolean }> {
    const page = pageOf(filter.page);
    let q: any = getSupabaseClient().from(REVISIONS).select(REV_COLUMNS);
    q = applySellerFilter<any>(q, resolveSellerFilter(scope, filter.requestedSellerId));
    if (q === null) return { revisions: [], page, hasMore: false };
    if (filter.status) q = q.eq('status', filter.status);
    if (filter.newNotLive) q = q.eq('kind', 'NEW').neq('status', 'APPROVED');
    const from = page * REVISION_PAGE_SIZE;
    // one row more than a page tells whether an older page exists; id breaks created_at ties so the order is fixed.
    // Offset paging: a revision added between two page loads shifts the rows, so a row can repeat or be skipped
    // (accepted for the admin screen; use keyset paging on (created_at, id) if that ever matters).
    const { data, error } = await q
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + REVISION_PAGE_SIZE);
    if (error) failDb(error, 'load listings');
    const rows = (data ?? []) as RevisionRow[];
    return { revisions: await this.views(rows.slice(0, REVISION_PAGE_SIZE), scope), page, hasMore: rows.length > REVISION_PAGE_SIZE };
  }

  async getRevision(scope: SellerScope, id: string): Promise<RevisionView> {
    const row = await this.load(scope, id);
    return (await this.views([row], scope))[0];
  }

  async createNewDraft(actor: ListingActor, scope: SellerScope, input: { sellerId: string; payload: ListingPayload }): Promise<RevisionView> {
    checkActorScope(actor, scope);
    const payload = cleanPayload(input.payload);
    if (typeof payload.name !== 'string' || payload.name.trim() === '') {
      throw new ValidationError('Request validation failed', [{ field: 'payload.name', message: 'Enter the product name', code: 'required' }]);
    }
    // the requested seller can only narrow the scope; outside it the seller does not exist for this caller
    const filter = resolveSellerFilter(scope, input.sellerId);
    if (filter.kind !== 'ONE') throw new NotFoundError('Seller not found');
    await this.requireDraftSeller(filter.sellerId);
    await this.checkDraftPhoto(actor, payload);
    const productId = `${slugify(payload.name)}-${randomBytes(3).toString('hex')}`;
    const row = await this.insertDraft({ product_id: productId, seller_id: filter.sellerId, kind: 'NEW', payload, base_updated_at: null }, actor);
    await this.log(actor, 'ESS_LISTING_DRAFTED', row.seller_id, row.product_id, row.id, { kind: 'NEW' });
    return (await this.views([row], scope))[0];
  }

  async createChangeDraft(actor: ListingActor, scope: SellerScope, productId: string, input: ListingPayload): Promise<RevisionView> {
    checkActorScope(actor, scope);
    const payload = cleanPayload(input);
    requireChange(payload);
    const live = await this.loadProduct(scope, productId);
    await this.requireDraftSeller(live.seller_id);
    // An open draft of the other side: say who holds it. Same side: the one-open-draft index answers (409 below).
    const { data: open, error: openError } = await getSupabaseClient()
      .from(REVISIONS)
      .select('id, author_kind')
      .eq('product_id', productId)
      .in('status', ['DRAFT', 'SUBMITTED'])
      .limit(1)
      .maybeSingle();
    if (openError) failDb(openError, 'load the listing');
    if (open) requireAuthorSide(actor, open as { author_kind?: string | null });
    await this.checkDraftPhoto(actor, payload);
    const row = await this.insertDraft(
      { product_id: productId, seller_id: live.seller_id, kind: 'CHANGE', payload, base_updated_at: live.updated_at },
      actor,
    );
    await this.log(actor, 'ESS_LISTING_DRAFTED', row.seller_id, productId, row.id, { kind: 'CHANGE' });
    return (await this.views([row], scope))[0];
  }

  /** Replaces the payload of a DRAFT. `expectedUpdatedAt` is the value the editor loaded: a draft changed since is 409. */
  async editDraft(actor: ListingActor, scope: SellerScope, id: string, input: ListingPayload, expectedUpdatedAt: string): Promise<RevisionView> {
    checkActorScope(actor, scope);
    const payload = cleanPayload(input);
    const cur = await this.load(scope, id);
    if (cur.status === 'SUBMITTED') throw new ConflictError('Only a draft can be edited. Withdraw this listing to change it.');
    // finished meanwhile, e.g. ESS closed the draft while the seller had it open
    if (cur.status !== 'DRAFT') throw new ConflictError('This listing changed. Reload it and try again.');
    requireAuthorSide(actor, cur);
    if (cur.kind === 'NEW') {
      if (typeof payload.name !== 'string' || payload.name.trim() === '') {
        throw new ValidationError('Request validation failed', [{ field: 'payload.name', message: 'Enter the product name', code: 'required' }]);
      }
    } else {
      requireChange(payload);
    }
    if (cur.updated_at !== expectedUpdatedAt) throw new ConflictError('This listing changed. Reload it and try again.');
    await this.checkDraftPhoto(actor, payload, cur.payload);
    const saved = await this.save(cur, { payload }, 'DRAFT', 'save the draft');
    return (await this.views([saved], scope))[0];
  }

  async submit(actor: ListingActor, scope: SellerScope, id: string): Promise<RevisionView> {
    checkActorScope(actor, scope);
    const cur = await this.load(scope, id);
    if (cur.status !== 'DRAFT') throw new ConflictError('Only a draft can be sent for review');
    requireAuthorSide(actor, cur);
    let candidate: ListingPayload = cur.payload;
    let relevant: Set<string> | null = null;
    if (cur.kind === 'CHANGE') {
      // judged on the result (live values with the change applied), but only the fields the change touches can block it
      // the caller's scope, not staffScope: a seller (R2) can only judge its own live product
      const liveRow = await this.loadProduct(scope, cur.product_id).catch((e) => {
        if (e instanceof NotFoundError) throw new ConflictError('The live product no longer exists');
        throw e;
      });
      candidate = { ...pickApproval(liveListing(liveRow)), ...cur.payload } as ListingPayload;
      relevant = new Set(Object.keys(cur.payload));
      if (['price', 'mrp', 'isCustomQuote'].some((k) => relevant!.has(k))) for (const k of ['price', 'mrp', 'isCustomQuote']) relevant.add(k);
    }
    // a seller may only use a photo of its own folder (the session's seller code; checkActorScope + load keep it the row's seller)
    const photoOwner: PhotoOwner | undefined = actor.kind === 'SELLER' ? { sellerCode: actor.seller.sellerCode } : undefined;
    const issues = submitIssues(candidate, photoOwner).filter((i) => relevant === null || relevant.has(i.field));
    if (issues.length > 0) {
      throw new ValidationError('This listing is not ready to send for review', issues.map((i) => ({ field: i.field, message: i.message, code: 'invalid' })));
    }
    // the file itself, looked up now: an address that was fine when the draft was saved may have no file any more
    const photo = await this.revisionPhotoProblem(cur);
    if (photo) {
      throw new ValidationError('This listing is not ready to send for review', [{ field: 'imageUrl', message: photo.message, code: 'invalid' }]);
    }
    const saved = await this.save(
      cur,
      { status: 'SUBMITTED', submitted_at: new Date().toISOString(), submitted_by: profileOf(actor) },
      'DRAFT',
      'send the listing for review',
    );
    await this.log(actor, 'ESS_LISTING_SUBMITTED', cur.seller_id, cur.product_id, cur.id);
    return (await this.views([saved], scope))[0];
  }

  /** DRAFT or SUBMITTED to WITHDRAWN. */
  async withdraw(actor: ListingActor, scope: SellerScope, id: string): Promise<RevisionView> {
    checkActorScope(actor, scope);
    const cur = await this.load(scope, id);
    if (cur.status !== 'DRAFT' && cur.status !== 'SUBMITTED') throw new ConflictError('This listing can no longer be withdrawn');
    requireAuthorSide(actor, cur);
    const saved = await this.save(cur, { status: 'WITHDRAWN' }, cur.status, 'withdraw the listing');
    await this.log(actor, 'ESS_LISTING_WITHDRAWN', cur.seller_id, cur.product_id, cur.id);
    return (await this.views([saved], scope))[0];
  }

  /** ESS Admin. Approves exactly the version the admin saw (`expectedUpdatedAt`); the database function does everything else. */
  async approve(actor: EssActor, id: string, expectedUpdatedAt: string): Promise<RevisionView> {
    if (!isAdmin(actor)) throw new ForbiddenError('Only an ESS Admin can approve a listing.');
    const sellerId = await this.checkPhotoForApproval(id);
    const { data, error } = await getSupabaseClient().rpc('approve_ess_product_revision', {
      p_revision: id,
      p_actor: actor.profileId,
      p_expected_updated_at: expectedUpdatedAt,
    });
    if (error) failRpc(error, 'approve the listing');
    const productId = (data as { productId?: string } | null)?.productId ?? null;
    await this.log(staffListingActor(actor), 'ESS_LISTING_APPROVED', sellerId, productId, id);
    return this.getRevision(staffScope(), id);
  }

  async reject(actor: EssActor, id: string, reason: string, expectedUpdatedAt: string): Promise<RevisionView> {
    if (!isAdmin(actor)) throw new ForbiddenError('Only an ESS Admin can reject a listing.');
    const { error } = await getSupabaseClient().rpc('reject_ess_product_revision', {
      p_revision: id,
      p_actor: actor.profileId,
      p_reason: reason,
      p_expected_updated_at: expectedUpdatedAt,
    });
    if (error) failRpc(error, 'reject the listing');
    const view = await this.getRevision(staffScope(), id);
    await this.log(staffListingActor(actor), 'ESS_LISTING_REJECTED', view.sellerId, view.productId, id, { reason: view.reviewReason });
    return view;
  }

  /**
   * R2.2b, ESS Admin: closes a seller's unsent draft that blocks the product. Only a seller-authored DRAFT, only the version
   * the admin saw. Nothing is deleted: the row ends as WITHDRAWN with the admin, time and reason, which the seller sees.
   * A listing already sent goes through approve or reject; ESS's own draft is withdrawn by ESS.
   */
  async closeDraft(actor: EssActor, id: string, reason: string, expectedUpdatedAt: string): Promise<RevisionView> {
    if (!isAdmin(actor)) throw new ForbiddenError('Only an ESS Admin can close a draft.');
    const why = typeof reason === 'string' ? reason.trim() : '';
    if (why === '') throw new ValidationError('A reason is required', [{ field: 'reason', message: 'A reason is required', code: 'required' }]);
    const cur = await this.load(staffScope(), id);
    if (sideOf(cur) !== 'SELLER') throw new ConflictError('This draft belongs to ESS. Withdraw it instead.');
    if (cur.status === 'SUBMITTED') throw new ConflictError('The seller sent this listing for review. Approve or reject it.');
    if (cur.status !== 'DRAFT') throw new ConflictError('This listing is already finished.');
    if (cur.updated_at !== expectedUpdatedAt) throw new ConflictError('This listing changed. Reload it and try again.');
    const saved = await this.save(
      cur,
      { status: 'WITHDRAWN', reviewed_by: actor.profileId, reviewed_at: new Date().toISOString(), review_reason: why },
      'DRAFT',
      'close the draft',
    );
    await this.log(staffListingActor(actor), 'ESS_LISTING_CLOSED', cur.seller_id, cur.product_id, cur.id, { reason: why, sellerId: cur.seller_id });
    return (await this.views([saved], staffScope()))[0];
  }

  /**
   * The Home counts: live = published products, waiting = SUBMITTED revisions, drafts = DRAFT revisions. Counted by the
   * database (no rows read), so more than 1000 are counted too.
   */
  async sellerListingCounts(scope: SellerScope): Promise<{ live: number; waiting: number; drafts: number }> {
    const count = async (table: string, column: string, value: string | boolean): Promise<number> => {
      let q: any = getSupabaseClient().from(table).select('id', { count: 'exact', head: true }).eq(column, value);
      q = applySellerFilter<any>(q, resolveSellerFilter(scope));
      if (q === null) return 0;
      const { count: found, error } = await q;
      if (error) failDb(error, 'count your listings');
      return found ?? 0;
    };
    const [live, waiting, drafts] = await Promise.all([
      count('ess_products', 'is_published', true),
      count(REVISIONS, 'status', 'SUBMITTED'),
      count(REVISIONS, 'status', 'DRAFT'),
    ]);
    return { live, waiting, drafts };
  }

  /** Every revision of a product (all statuses), newest first, within the scope. */
  async history(scope: SellerScope, productId: string): Promise<RevisionView[]> {
    let q: any = getSupabaseClient().from(REVISIONS).select(REV_COLUMNS).eq('product_id', productId);
    q = applySellerFilter<any>(q, resolveSellerFilter(scope));
    if (q === null) return [];
    const { data, error } = await q.order('created_at', { ascending: false });
    if (error) failDb(error, 'load the history');
    return this.views((data ?? []) as RevisionRow[], scope);
  }

  /**
   * The live products in scope (taken-down ones included), by name then id, PRODUCT_PAGE_SIZE per page; `hasMore` says
   * whether another page exists. Each has its open draft, who took it down, and the latest review if ESS rejected it or
   * closed the draft. Another seller's products never appear.
   */
  async listProducts(scope: SellerScope, filter: { page?: number } = {}): Promise<{ products: ProductSummary[]; page: number; hasMore: boolean }> {
    const page = pageOf(filter.page);
    let q: any = getSupabaseClient().from('ess_products').select(SUMMARY_COLUMNS);
    q = applySellerFilter<any>(q, resolveSellerFilter(scope));
    if (q === null) return { products: [], page, hasMore: false };
    const from = page * PRODUCT_PAGE_SIZE;
    const { data, error } = await q.order('name', { ascending: true }).order('id', { ascending: true }).range(from, from + PRODUCT_PAGE_SIZE);
    if (error) failDb(error, 'load the products');
    const rows = (data ?? []) as Array<Record<string, any>>;
    return { products: await this.summaries(scope, rows.slice(0, PRODUCT_PAGE_SIZE)), page, hasMore: rows.length > PRODUCT_PAGE_SIZE };
  }

  /** One live product as in the list. Outside the scope (or unknown) is 404. */
  async getProductSummary(scope: SellerScope, productId: string): Promise<ProductSummary> {
    return (await this.summaries(scope, [await this.loadProduct(scope, productId)]))[0];
  }

  /* ---------------------------------------------------------------- immediate changes (no revision) */

  async setStock(actor: ListingActor, scope: SellerScope, productId: string, stock: number) {
    checkActorScope(actor, scope);
    if (!Number.isInteger(stock) || stock < 0 || stock > 100_000) {
      throw new ValidationError('Request validation failed', [{ field: 'stock', message: 'Stock is a whole number from 0 to 100000', code: 'invalid' }]);
    }
    const { sellerId, saved } = await this.writeNow(scope, productId, { stock, in_stock: stock > 0 }, 'set the stock');
    await this.log(actor, 'ESS_PRODUCT_STOCK_SET', sellerId, productId, null, { stock });
    return saved;
  }

  /**
   * Take down (false) or put back (true). Both are immediate: a put-back needs no approval. A take-down records the
   * actor's side (an ESS take-down stays ESS's even if the seller takes it down again); a put-back clears it, but a
   * seller cannot put back what ESS took down (409, nothing written).
   */
  async setPublished(actor: ListingActor, scope: SellerScope, productId: string, published: boolean) {
    checkActorScope(actor, scope);
    let before: AuthorKind | null = null;
    const { sellerId, saved } = await this.writeNow(
      scope,
      productId,
      (cur) => {
        const by = takenDownBy(cur);
        before = by;
        if (!published) return { is_published: false, taken_down_by_kind: by === 'STAFF' ? 'STAFF' : actor.kind };
        if (actor.kind === 'SELLER' && by === 'STAFF') throw new AppError(409, 'TAKEN_DOWN_BY_ESS', 'ESS took this product down. Contact ESS.');
        return { is_published: true, taken_down_by_kind: null };
      },
      published ? 'put the product back' : 'take the product down',
    );
    // R2.2b: ESS taking down what the seller already hid only changes who holds it; it is never on the website in between
    const converted = !published && actor.kind === 'STAFF' && before === 'SELLER';
    await this.log(actor, published ? 'ESS_PRODUCT_PUT_BACK' : 'ESS_PRODUCT_TAKEN_DOWN', sellerId, productId, null, converted ? { previouslyTakenDownBy: 'SELLER' } : {});
    return saved;
  }

  /** ESS Admin only: where the product sits on the website. */
  async setDisplayOrder(actor: EssActor, productId: string, order: number) {
    if (!isAdmin(actor)) throw new ForbiddenError('Only an ESS Admin can change the display order.');
    if (!Number.isInteger(order) || order < 0 || order > 100_000) {
      throw new ValidationError('Request validation failed', [{ field: 'displayOrder', message: 'Display order is a whole number from 0 to 100000', code: 'invalid' }]);
    }
    const { sellerId, saved } = await this.writeNow(staffScope(), productId, { display_order: order }, 'set the display order');
    await this.log(staffListingActor(actor), 'ESS_PRODUCT_DISPLAY_ORDER_SET', sellerId, productId, null, { displayOrder: order });
    return saved;
  }

  /* ------------------------------------------------------------------ internals */

  /** What is wrong with a revision's photo, if it sets one (listingPhotos.ts). The seller code is read here, from the row's seller. */
  private async revisionPhotoProblem(row: { author_kind?: string | null; seller_id: string; payload?: unknown }) {
    const image = ((row.payload ?? {}) as Record<string, unknown>).imageUrl;
    if (image === undefined || image === null) return null;
    const { data, error } = await getSupabaseClient().from('sellers').select('id, seller_code').eq('id', row.seller_id).maybeSingle();
    if (error) failDb(error, 'load the seller');
    const code = (data as { seller_code?: unknown } | null)?.seller_code;
    return photoProblem(image, { authorKind: sideOf(row), sellerCode: typeof code === 'string' ? code : null });
  }

  /**
   * R2.2b: a seller's draft may not even be saved with a photo that is not its own, or that is not there. Editing other
   * fields of a draft does not judge the photo again (submit does). Staff drafts are checked when sent for review.
   */
  private async checkDraftPhoto(actor: ListingActor, payload: ListingPayload, previous?: ListingPayload): Promise<void> {
    const image = payload.imageUrl;
    if (actor.kind !== 'SELLER' || image === undefined || image === null || image === previous?.imageUrl) return;
    const problem = await photoProblem(image, { authorKind: 'SELLER', sellerCode: actor.seller.sellerCode });
    if (problem) throw new ValidationError('Request validation failed', [{ field: 'payload.imageUrl', message: problem.message, code: 'invalid' }]);
  }

  /**
   * Before ESS approves a revision, its photo is checked again on its own (409 otherwise): it does not trust that submit
   * checked it, and the file may have gone since. A revision changed after this read is refused by the database function
   * (its updated_at no longer matches expectedUpdatedAt), so the version checked is the version approved. An unknown id,
   * or a revision that is not waiting for review, is left to the function. Returns the revision's seller (for the log).
   */
  private async checkPhotoForApproval(id: string): Promise<string | null> {
    const { data, error } = await getSupabaseClient().from(REVISIONS).select('id, status, author_kind, seller_id, payload').eq('id', id).maybeSingle();
    if (error) {
      if (error.code === '22P02') throw new NotFoundError('Listing not found');
      failDb(error, 'load the listing');
    }
    const row = data as { status: string; author_kind?: string | null; seller_id: string; payload?: unknown } | null;
    if (!row) return null;
    if (row.status !== 'SUBMITTED') return row.seller_id;
    const problem = await this.revisionPhotoProblem(row);
    if (!problem) return row.seller_id;
    if (problem.kind === 'NOT_ALLOWED') {
      throw sideOf(row) === 'SELLER'
        ? new AppError(409, 'PHOTO_NOT_SELLERS', 'This photo does not belong to the seller. Reject the listing.')
        : new AppError(409, 'PHOTO_NOT_ALLOWED', 'This photo cannot be used for this seller. Reject the listing.');
    }
    throw problem.kind === 'MISSING'
      ? new AppError(409, 'PHOTO_MISSING', 'The photo of this listing is no longer available. Reject the listing and ask for a new photo.')
      : new AppError(409, 'PHOTO_BAD_FILE', 'The photo of this listing cannot be used. Reject the listing and ask for a new photo.');
  }

  /** Product rows (already read inside the scope) to summaries. */
  private async summaries(scope: SellerScope, rows: Array<Record<string, any>>): Promise<ProductSummary[]> {
    // the query is already narrowed; this is the same belt-and-braces as assertInScope for single rows
    const products = rows.filter((p) => scope.kind !== 'SELLER' || p.seller_id === scope.sellerId);
    if (products.length === 0) return [];
    const open = new Map<string, ProductSummary['openRevision']>();
    const lastReview = new Map<string, { id: string; status: string; at: string; reason: string | null }>();
    for (let from = 0; ; from += READ_CHUNK) {
      let q: any = getSupabaseClient()
        .from(REVISIONS)
        .select('id, product_id, seller_id, status, author_kind, reviewed_at, review_reason')
        .in('product_id', products.map((p) => p.id as string));
      q = applySellerFilter<any>(q, resolveSellerFilter(scope));
      if (q === null) break;
      const { data, error } = await q.order('id', { ascending: true }).range(from, from + READ_CHUNK - 1);
      if (error) failDb(error, 'load the products');
      const revs = (data ?? []) as Array<Record<string, any>>;
      for (const r of revs) {
        if (r.status === 'DRAFT' || r.status === 'SUBMITTED') {
          open.set(r.product_id, { id: r.id, status: r.status, authorKind: sideOf(r) });
        } else if (typeof r.reviewed_at === 'string') {
          const prev = lastReview.get(r.product_id);
          if (!prev || r.reviewed_at > prev.at) lastReview.set(r.product_id, { id: r.id, status: r.status, at: r.reviewed_at, reason: r.review_reason ?? null });
        }
      }
      if (revs.length < READ_CHUNK) break;
    }
    return products.map((p) => {
      const review = lastReview.get(p.id);
      return {
        productId: p.id,
        name: p.name ?? null,
        price: p.price === null || p.price === undefined ? null : Number(p.price),
        stock: Number(p.stock ?? 0),
        isPublished: p.is_published !== false,
        takenDownBy: takenDownBy(p),
        openRevision: open.get(p.id) ?? null,
        lastRejection: review?.status === 'REJECTED' ? { reason: review.reason, at: review.at } : null,
        lastClosed: review && closedByEss({ status: review.status, reviewed_at: review.at }) ? { id: review.id, reason: review.reason, at: review.at } : null,
      };
    });
  }

  /**
   * One guarded update of a product (it must still be exactly as read). It never touches approval fields, so an open change
   * draft stays true: its base is moved to the product's new `updated_at` (without this every stock change would end every
   * pending review with LIVE_CHANGED). If that follow-up fails the draft is simply refused at approval (LIVE_CHANGED) and
   * staff redraft: the safe direction.
   */
  private async writeNow(
    scope: SellerScope,
    productId: string,
    fields: Record<string, unknown> | ((cur: Record<string, any>) => Record<string, unknown>),
    action: string,
  ) {
    const cur = await this.loadProduct(scope, productId);
    const { data, error } = await getSupabaseClient()
      .from('ess_products')
      .update(typeof fields === 'function' ? fields(cur) : fields)
      .eq('id', productId)
      .eq('updated_at', cur.updated_at)
      .select(LIVE_COLUMNS)
      .maybeSingle();
    if (error) failDb(error, action);
    if (!data) throw new AppError(409, 'RETRYABLE_CONFLICT', 'The product was changed by someone else. Reload and try again.');
    const saved = data as unknown as Record<string, any>;
    const { error: rebaseError } = await getSupabaseClient()
      .from(REVISIONS)
      .update({ base_updated_at: saved.updated_at })
      .eq('product_id', productId)
      .eq('kind', 'CHANGE')
      .in('status', ['DRAFT', 'SUBMITTED'])
      .eq('base_updated_at', cur.updated_at);
    if (rebaseError) logger.warn('Listing draft could not be re-based after an immediate change', { productId, code: rebaseError.code });
    // sellerId is for the activity log only; `saved` is what the caller may answer with
    return {
      sellerId: cur.seller_id as string,
      saved: {
        productId,
        stock: Number(saved.stock ?? 0),
        inStock: Boolean(saved.in_stock),
        isPublished: saved.is_published !== false,
        displayOrder: Number(saved.display_order ?? 100),
        takenDownBy: takenDownBy(saved),
        updatedAt: saved.updated_at as string,
      },
    };
  }

  /** One revision by id inside the scope: outside it (or unknown) is 404, never 403. */
  private async load(scope: SellerScope, id: string): Promise<RevisionRow> {
    let q: any = getSupabaseClient().from(REVISIONS).select(REV_COLUMNS).eq('id', id);
    q = applySellerFilter<any>(q, resolveSellerFilter(scope));
    if (q === null) throw new NotFoundError('Listing not found');
    const { data, error } = await q.maybeSingle();
    if (error) {
      if (error.code === '22P02') throw new NotFoundError('Listing not found');
      failDb(error, 'load the listing');
    }
    if (!data) throw new NotFoundError('Listing not found');
    const row = data as RevisionRow;
    assertInScope(scope, row.seller_id);
    return row;
  }

  private async loadProduct(scope: SellerScope, productId: string): Promise<Record<string, any>> {
    let q: any = getSupabaseClient().from('ess_products').select(LIVE_COLUMNS).eq('id', productId);
    q = applySellerFilter<any>(q, resolveSellerFilter(scope));
    if (q === null) throw new NotFoundError('Product not found');
    const { data, error } = await q.maybeSingle();
    if (error) failDb(error, 'load the product');
    if (!data) throw new NotFoundError('Product not found');
    assertInScope(scope, (data as any).seller_id);
    return data as Record<string, any>;
  }

  /** New drafts are allowed for a seller that is ACTIVE or still PENDING_REVIEW; approval is the real gate. */
  private async requireDraftSeller(sellerId: string): Promise<void> {
    const { data, error } = await getSupabaseClient().from('sellers').select('id, status').eq('id', sellerId).maybeSingle();
    if (error) failDb(error, 'load the seller');
    if (!data) throw new NotFoundError('Seller not found');
    const status = (data as { status: string }).status;
    if (status !== 'ACTIVE' && status !== 'PENDING_REVIEW') throw new ConflictError('This seller is not active');
  }

  private async insertDraft(
    fields: { product_id: string; seller_id: string; kind: RevisionKind; payload: ListingPayload; base_updated_at: string | null },
    actor: ListingActor,
  ): Promise<RevisionRow> {
    const { data, error } = await getSupabaseClient()
      .from(REVISIONS)
      .insert({ ...fields, status: 'DRAFT', author_kind: actor.kind, created_by: profileOf(actor) })
      .select(REV_COLUMNS)
      .single();
    if (error || !data) failDb(error ?? {}, 'save the draft');
    return data as unknown as RevisionRow;
  }

  /**
   * Writes only if the revision is still exactly as read (status and updated_at). The database moves `updated_at` on every
   * change, so a reviewer holding the old value is refused at approval. No row matched: 409.
   */
  private async save(cur: RevisionRow, updates: Record<string, unknown>, fromStatus: RevisionStatus, action: string): Promise<RevisionRow> {
    const { data, error } = await getSupabaseClient()
      .from(REVISIONS)
      .update(updates)
      .eq('id', cur.id)
      .eq('status', fromStatus)
      .eq('updated_at', cur.updated_at)
      .select(REV_COLUMNS)
      .maybeSingle();
    if (error) failDb(error, action);
    if (!data) throw new ConflictError('This listing changed. Reload it and try again.');
    return data as unknown as RevisionRow;
  }

  /**
   * Every row carries the seller it belongs to, so the seller can see it (sellerActivity.service). A seller actor's comes
   * from the session; for staff it is `sellerId`, the seller of the row that was written.
   */
  private async log(actor: ListingActor, action: string, sellerId: string | null, productId: string | null, revisionId: string | null, extra: Record<string, unknown> = {}) {
    await logActivity({
      actorProfileId: profileOf(actor),
      ...(actor.kind === 'SELLER'
        ? { actorKind: 'SELLER' as const, sellerId: actor.seller.sellerId }
        : { actorKind: actorKind(actor.staff), sellerId }),
      action,
      entityType: ENTITY,
      entityId: null,
      details: { productId, revisionId, ...extra },
    });
  }

  /**
   * Rows to views: seller and person names, the live listing, and the before-values, in three batched reads. For a seller
   * scope no ESS staff name is shown: a staff-written draft and every reviewer are "ESS team"; the seller's own users'
   * names are kept.
   */
  private async views(rows: RevisionRow[], scope: SellerScope): Promise<RevisionView[]> {
    if (rows.length === 0) return [];
    const forSeller = scope.kind === 'SELLER';
    const supabase = getSupabaseClient();
    const uniq = (xs: Array<string | null>) => [...new Set(xs.filter((x): x is string => typeof x === 'string'))];
    const [products, sellers, people] = await Promise.all([
      supabase.from('ess_products').select(LIVE_COLUMNS).in('id', uniq(rows.map((r) => r.product_id))),
      supabase.from('sellers').select('id, trade_name, legal_name').in('id', uniq(rows.map((r) => r.seller_id))),
      supabase.from('profiles').select('id, full_name').in('id', uniq(rows.flatMap((r) => [r.created_by, r.reviewed_by]))),
    ]);
    for (const r of [products, sellers, people]) if (r.error) failDb(r.error, 'load the listing details');
    const live = new Map(((products.data ?? []) as unknown as Array<Record<string, any>>).map((p) => [p.id as string, liveListing(p)]));
    const sellerName = new Map(((sellers.data ?? []) as Array<any>).map((s) => [s.id as string, (s.trade_name || s.legal_name || null) as string | null]));
    const personName = new Map(((people.data ?? []) as Array<any>).map((p) => [p.id as string, (p.full_name ?? null) as string | null]));

    return rows.map((r) => {
      const liveNow = live.get(r.product_id) ?? null;
      const open = r.status === 'DRAFT' || r.status === 'SUBMITTED';
      let before: Record<string, unknown> | null = null;
      if (r.status === 'APPROVED') before = r.before ?? null;
      else if (open && r.kind === 'CHANGE' && liveNow) before = pick(liveNow, Object.keys(r.payload));
      return {
        id: r.id,
        productId: r.product_id,
        sellerId: r.seller_id,
        sellerName: sellerName.get(r.seller_id) ?? null,
        kind: r.kind,
        status: r.status,
        authorKind: sideOf(r),
        payload: r.payload,
        before,
        live: liveNow,
        createdBy: r.created_by,
        createdByName: forSeller && sideOf(r) === 'STAFF' ? ESS_TEAM_NAME : personName.get(r.created_by) ?? null,
        submittedAt: r.submitted_at ?? null,
        submittedBy: r.submitted_by ?? null,
        reviewedAt: r.reviewed_at ?? null,
        reviewedBy: r.reviewed_by ?? null,
        reviewedByName: r.reviewed_by ? (forSeller ? ESS_TEAM_NAME : personName.get(r.reviewed_by) ?? null) : null,
        reviewReason: r.review_reason ?? null,
        closedByEss: closedByEss(r),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        baseUpdatedAt: r.base_updated_at ?? null,
      };
    });
  }
}

const pickApproval = (live: LiveListing): Record<string, unknown> =>
  Object.fromEntries(LISTING_APPROVAL_FIELDS.map((f) => [f, (live as Record<string, unknown>)[f]]));

export const listingsService = new ListingsService();
