import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { essAdminService } from '../src/services/essAdmin.service.js';
import { enquiriesService } from '../src/services/marketplace/enquiries.service.js';
import { essSiteService } from '../src/services/essSite.service.js';
import { sellersService } from '../src/services/marketplace/sellers.service.js';
import { listingsService, staffListingActor } from '../src/services/marketplace/listings.service.js';
import { sellerUsersService } from '../src/services/marketplace/sellerUsers.service.js';
import { sellerActivityService } from '../src/services/marketplace/sellerActivity.service.js';
import { sellerNotificationsService } from '../src/services/marketplace/sellerNotifications.service.js';
import { sellerChangeRequestsService } from '../src/services/marketplace/sellerChangeRequests.service.js';
import { sellerInsightsService } from '../src/services/marketplace/sellerInsights.service.js';
import { outboxService } from '../src/services/outbox.service.js';
import { ForbiddenError, NotFoundError } from '../src/utils/errors.js';
import type { SellerScope } from '../src/services/marketplace/scope.js';
import type { EssActor } from '../src/middleware/essActor.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));
vi.mock('../src/services/audit.service.js', () => ({ logActivity: vi.fn(async () => undefined) }));

/**
 * Seller scope test matrix (S14 R1, Task 4 Step 1b; Global Constraints "Seller scope cannot be widened").
 *
 * MATRIX holds every service operation that reads or writes seller-owned data. Each later task appends
 * its operations when it adds them (Task 5a sellersService, Task 6 listingsService (registered), Task 10 enquiries incl. hand-over). The guard at the bottom fails when a service method that looks like a
 * list/single-record operation is in none of: MATRIX, PENDING_SCOPE, NOT_SELLER_DATA.
 *
 * In R1 this runs at the service layer only (no seller routes exist); R2 adds the route layer.
 */

/* ------------------------------------------------------------------ fake database: sellers S and X */
type Row = Record<string, any>;
let db: Record<string, Row[]>;
/** Seller ids of web_intake_items rows a call read or changed. */
let touched: { read: string[]; written: string[] };

const valueAt = (r: Row, path: string) => path.split('.').reduce<any>((v, k) => (Array.isArray(v) ? v[0] : v)?.[k], r);

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'insert' | 'update' = 'select';
  let window: [number, number] | null = null;
  let payload: any = null;
  const rows = () => (db[table] ??= []);
  const run = async () => {
    if (op === 'insert') {
      const items = Array.isArray(payload) ? payload : [payload];
      const out = items.map((it: Row) => ({ id: `${table}-${rows().length + 1}`, ...it }));
      rows().push(...out);
      if (table === 'ess_product_revisions' || table === 'ess_products' || table === 'seller_change_requests') touched.written.push(...out.map((r: Row) => r.seller_id));
      return { data: out, error: null };
    }
    const matched = rows().filter((r) => filters.every((f) => f(r)));
    if (table === 'web_intake_items' || table === 'ess_products' || table === 'ess_product_revisions') {
      (op === 'update' ? touched.written : touched.read).push(...matched.map((r) => r.seller_id));
    }
    if (table === 'seller_notifications' || table === 'seller_change_requests') (op === 'update' ? touched.written : touched.read).push(...matched.map((r) => r.seller_id));
    // A sellers row is seller-owned by its own id.
    if (table === 'sellers') (op === 'update' ? touched.written : touched.read).push(...matched.map((r) => r.id));
    if (op === 'update') matched.forEach((r) => Object.assign(r, payload));
    // A paged read ends on an empty page, so the range is real.
    return { data: window ? matched.slice(window[0], window[1] + 1) : matched, error: null };
  };
  const b: any = {
    select: () => b,
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), b),
    eq: (c: string, v: any) => (filters.push((r) => valueAt(r, c) === v), b),
    in: (c: string, vs: any[]) => (filters.push((r) => vs.includes(valueAt(r, c))), b),
    is: (c: string, v: any) => (filters.push((r) => (valueAt(r, c) ?? null) === v), b),
    not: (c: string, _op: 'is', v: any) => (filters.push((r) => (valueAt(r, c) ?? null) !== v), b),
    order: () => b,
    limit: () => b,
    range: (from: number, to: number) => ((window = [from, to]), b),
    gte: (c: string, v: any) => (filters.push((r) => valueAt(r, c) >= v), b),
    maybeSingle: async () => {
      const r = await run();
      return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error };
    },
    single: async () => b.maybeSingle(),
    then: (res: any, rej: any) => run().then(res, rej),
  };
  return b;
}

const intakeFor = (id: string) => ({
  id, intake_number: `WEB-${id}`, tracking_code: `ESS-${id}`, status: 'APPROVED', contact_name: 'Priya', contact_phone: '9820011122',
  contact_email: null, area: null, city: 'Thane', pincode: '400703', message: null, created_at: '2026-12-01T05:00:00Z',
});
const line = (id: string, sellerId: string) => ({
  id, intake_id: `intake-${sellerId}`, line_no: 1, item_type: 'PRODUCT', product_id: `p-${sellerId}`, seller_id: sellerId,
  item_name: `AC of ${sellerId}`, quantity: 1, notes: null, line_status: 'QUOTE_PENDING', price_snapshot: null,
  quote_total: null, quote_note: null, quoted_at: null, created_at: '2026-12-01T05:00:00Z', intake: intakeFor(`intake-${sellerId}`),
});

function installDb() {
  touched = { read: [], written: [] };
  db = {
    // S is the seller the scope is for (today: ESS, first party); X is any other seller.
    sellers: [
      { id: 'S', seller_code: 'ESS', legal_name: 'ESS Ltd', trade_name: null, is_first_party: true, status: 'ACTIVE' },
      { id: 'X', seller_code: 'OUT1', legal_name: 'OUT1 Ltd', trade_name: null, is_first_party: false, status: 'ACTIVE' },
    ],
    web_intake_items: [line('line-S1', 'S'), line('line-S2', 'S'), line('line-X1', 'X'), line('line-X2', 'X')],
    ess_products: [
      { id: 'p-S', name: 'AC of S', seller_id: 'S', price: 1800, mrp: 2000, stock: 4, in_stock: true, is_published: true, updated_at: 'P-S-1' },
      { id: 'p-X', name: 'AC of X', seller_id: 'X', price: 1800, mrp: 2000, stock: 4, in_stock: true, is_published: true, updated_at: 'P-X-1' },
    ],
    // one open price-change draft per seller, based on that seller's product
    ess_product_revisions: ['S', 'X'].map((s) => ({
      id: `rev-${s}`, product_id: `p-${s}`, seller_id: s, kind: 'CHANGE', status: 'DRAFT', payload: { price: 1500 }, base_updated_at: `P-${s}-1`,
      before: null, created_by: 'staff-1', submitted_at: null, submitted_by: null, reviewed_at: null, reviewed_by: null, review_reason: null,
      created_at: '2026-12-01T00:00:00Z', updated_at: `R-${s}-1`,
    })),
  };
  vi.mocked(getSupabaseClient).mockReturnValue({ from: (t: string) => query(t) } as any);
}

const actor: EssActor = { profileId: 'staff-1', email: null, name: null, roles: ['ESS_STAFF'], isPysAdmin: false };
/** Seller verification and status changes are ESS Admin actions; the scope still decides which seller they reach. */
const adminActor: EssActor = { profileId: 'admin-1', email: null, name: 'Admin', roles: ['ESS_ADMIN'], isPysAdmin: false };
const lineOf = (sellerId: string) => db.web_intake_items.find((r) => r.seller_id === sellerId)!;
/** The matrix seller S is the first-party seller; hand-over only exists for outside sellers, so those rows make the target one. */
const makeOutside = (sellerId: string) => {
  db.sellers.find((r) => r.id === sellerId)!.is_first_party = false;
};
/** A seller sees only lines that were handed over. */
const handOverAll = () => db.web_intake_items.forEach((r) => (r.seller_notified_at = '2026-12-01T06:00:00Z'));
const revOf = (sellerId: string) => db.ess_product_revisions.find((r) => r.seller_id === sellerId)!;

/* ------------------------------------------------------------------ the matrix */
interface MatrixRow {
  /** `service.method` as it appears in the code. */
  op: string;
  kind: 'list' | 'single';
  /**
   * SELLER_SCOPE: the operation takes `(scope, requestedSellerId?)` and goes through resolveSellerFilter.
   * IMPLICIT_FIRST_PARTY: R1 code that predates SellerScope and always acts for the first-party seller
   * (actorSellerId). It is tested with S = the first-party seller; `until` names the task that switches it
   * to SellerScope, at which point its `scoping` changes and case (b) for a requested id applies.
   * SCOPE_ONLY: takes a scope and no requested id (a count), so case (b) does not apply.
   */
  scoping: 'SELLER_SCOPE' | 'SCOPE_ONLY' | 'IMPLICIT_FIRST_PARTY';
  until?: string;
  /**
   * list: returns the seller ids of the records returned.
   * single: acts on one record owned by `targetSellerId`. `smuggled` is a body/query-like extra field
   * (`sellerId: 'X'`) that must be ignored.
   */
  run(ctx: { scope: SellerScope; requestedSellerId?: string; targetSellerId: string; smuggled: Record<string, unknown> }): Promise<string[] | void>;
}

const MATRIX: MatrixRow[] = [
  {
    op: 'enquiriesService.listEnquiries',
    kind: 'list',
    scoping: 'SELLER_SCOPE',
    async run({ scope, requestedSellerId }) {
      const out = await enquiriesService.listEnquiries(staffListingActor(actor), scope, { requestedSellerId });
      return out.map((e) => db.web_intake_items.find((r) => r.id === e.lineId)!.seller_id);
    },
  },
  {
    op: 'enquiriesService.enquiryDueCounts',
    kind: 'list',
    scoping: 'SCOPE_ONLY',
    async run({ scope }) {
      const { overdue, escalate } = await enquiriesService.enquiryDueCounts(scope);
      // Every waiting line of the fake database is long past due: the count is the scope's own lines, no more.
      const own = db.web_intake_items.filter((r) => scope.kind === 'SELLER' && r.seller_id === scope.sellerId);
      expect(overdue + escalate).toBe(own.length);
      return own.map((r) => r.seller_id);
    },
  },
  {
    op: 'enquiriesService.listSellerEnquiries',
    kind: 'list',
    scoping: 'SCOPE_ONLY',
    async run({ scope, smuggled }) {
      handOverAll();
      const out = await enquiriesService.listSellerEnquiries(scope, { tab: 'waiting', ...smuggled });
      return out.enquiries.map((e) => db.web_intake_items.find((r) => r.id === e.lineId)!.seller_id);
    },
  },
  {
    op: 'enquiriesService.sellerEnquiryCounts',
    kind: 'list',
    scoping: 'SCOPE_ONLY',
    async run({ scope }) {
      handOverAll();
      const { waiting } = await enquiriesService.sellerEnquiryCounts(scope);
      const own = db.web_intake_items.filter((r) => scope.kind === 'SELLER' && r.seller_id === scope.sellerId);
      expect(waiting).toBe(own.length);
      return own.map((r) => r.seller_id);
    },
  },
  {
    op: 'sellerActivityService.listSellerActivity',
    kind: 'list',
    scoping: 'SCOPE_ONLY',
    async run({ scope }) {
      handOverAll();
      db.activity_logs = ['S', 'X'].map((s) => ({
        id: `act-${s}`, seller_id: s, action: 'ESS_ENQUIRY_QUOTED', actor_profile_id: 'staff-1', actor_kind: 'ESS_STAFF',
        entity_id: `intake-${s}`, details: { total: 1 }, created_at: '2026-12-02T00:00:00Z',
      }));
      // takes the session's seller actor: there is no requested id to smuggle in (the route test sends one)
      const sellerActor = { sellerId: (scope as { sellerId: string }).sellerId, profileId: 'person' };
      const { items } = await sellerActivityService.listSellerActivity(sellerActor as any, 1);
      // each row's number is looked up among the scope's own lines only
      for (const i of items) expect(i.subject).toBe(`WEB-intake-${i.id.slice(4)}`);
      return items.map((i) => db.activity_logs.find((r) => r.id === i.id)!.seller_id as string);
    },
  },
  {
    op: 'sellerNotificationsService.listMessages',
    kind: 'list',
    scoping: 'SCOPE_ONLY',
    async run({ scope }) {
      db.seller_notifications = ['S', 'X'].map((s) => ({ id: `msg-${s}`, seller_id: s, kind: 'SELLER_SUSPENDED', read_at: null }));
      const { messages } = await sellerNotificationsService.listMessages(scope, 1);
      return messages.map((m) => db.seller_notifications.find((r) => r.id === m.id)!.seller_id as string);
    },
  },
  {
    op: 'sellerNotificationsService.markRead',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId }) {
      db.seller_notifications = ['S', 'X'].map((s) => ({ id: `msg-${s}`, seller_id: s, read_at: null }));
      // takes the session's seller actor, as the route does
      const sellerActor = { sellerId: (scope as { sellerId: string }).sellerId, profileId: 'person' };
      await sellerNotificationsService.markRead(sellerActor as any, `msg-${targetSellerId}`);
    },
  },
  {
    op: 'sellerChangeRequestsService.getCompany',
    kind: 'list',
    scoping: 'SCOPE_ONLY',
    async run({ scope }) {
      db.seller_change_requests = ['S', 'X'].map((s) => ({ id: `req-${s}`, seller_id: s, status: 'PENDING', payload: {}, base: {} }));
      // takes the session's seller actor, as the route does
      const sellerActor = { sellerId: (scope as { sellerId: string }).sellerId, role: 'OWNER', sellerStatus: 'ACTIVE' };
      const { company, pending } = await sellerChangeRequestsService.getCompany(sellerActor as any);
      expect(pending!.id).toBe(`req-${sellerActor.sellerId}`);
      return [db.sellers.find((r) => r.legal_name === company.legalName)!.id as string];
    },
  },
  {
    op: 'sellerChangeRequestsService.listChangeRequests',
    kind: 'list',
    scoping: 'SCOPE_ONLY',
    async run({ scope }) {
      db.seller_change_requests = ['S', 'X'].map((s) => ({ id: `req-${s}`, seller_id: s, status: 'PENDING', payload: {}, base: {} }));
      const { requests } = await sellerChangeRequestsService.listChangeRequests(scope, 1);
      return requests.map((r) => db.seller_change_requests.find((x) => x.id === r.id)!.seller_id as string);
    },
  },
  {
    op: 'sellerInsightsService.getSellerInsights',
    kind: 'list',
    scoping: 'SCOPE_ONLY',
    async run({ scope }) {
      const now = new Date().toISOString();
      db.web_intake_items.forEach((r) => (r.seller_notified_at = now));
      // X's log row names a line of S: it must never be read for S
      db.activity_logs = ['S', 'X'].map((s) => ({ id: `act-${s}`, seller_id: s, action: 'ESS_ENQUIRY_QUOTED', details: { lineId: 'line-S1' }, created_at: now }));
      const out = await sellerInsightsService.getSellerInsights(scope);
      const own = db.web_intake_items.filter((r) => scope.kind === 'SELLER' && r.seller_id === scope.sellerId);
      expect(out.enquiries.reduce((a, b) => a + b, 0)).toBe(own.length);
      expect(out.topProducts.map((p) => [p.name, p.count])).toEqual(own.length ? [['AC of S', own.length]] : []);
      return own.map((r) => r.seller_id);
    },
  },
  {
    op: 'enquiriesService.quoteEnquiry',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      handOverAll(); // a seller scope reaches handed-over lines only
      await (enquiriesService.quoteEnquiry as any)(staffListingActor(actor), scope, lineOf(targetSellerId).id, { total: 40000, ...smuggled });
    },
  },
  {
    op: 'enquiriesService.closeEnquiry',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      handOverAll(); // a seller scope reaches handed-over lines only
      await (enquiriesService.closeEnquiry as any)(staffListingActor(actor), scope, lineOf(targetSellerId).id, { result: 'SOLD', ...smuggled });
    },
  },
  {
    op: 'enquiriesService.handoverEnquiry',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      handOverAll();
      makeOutside(targetSellerId); // an ESS line needs no hand-over; the scope rules are the same for an outside seller
      await (enquiriesService.handoverEnquiry as any)(staffListingActor(actor), scope, lineOf(targetSellerId).id, smuggled);
    },
  },
  {
    op: 'enquiriesService.getHandoverText',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      handOverAll();
      makeOutside(targetSellerId);
      await (enquiriesService.getHandoverText as any)(staffListingActor(actor), scope, lineOf(targetSellerId).id, smuggled);
    },
  },
  {
    op: 'enquiriesService.setEnquiryNote',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      handOverAll();
      await (enquiriesService.setEnquiryNote as any)(staffListingActor(actor), scope, lineOf(targetSellerId).id, 'Chased', smuggled);
    },
  },
  {
    op: 'sellersService.list',
    kind: 'list',
    scoping: 'SELLER_SCOPE',
    async run({ scope, requestedSellerId }) {
      const out = await sellersService.list(scope, requestedSellerId);
      return out.map((v) => v.id);
    },
  },
  {
    op: 'sellersService.get',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      // a seller id smuggled into the call's extra argument must not matter; the scope decides
      await (sellersService.get as any)(scope, targetSellerId, smuggled);
    },
  },
  {
    op: 'listingsService.listRevisions',
    kind: 'list',
    scoping: 'SELLER_SCOPE',
    async run({ scope, requestedSellerId }) {
      return (await listingsService.listRevisions(scope, { requestedSellerId })).revisions.map((v) => v.sellerId);
    },
  },
  {
    op: 'listingsService.history',
    kind: 'list',
    scoping: 'SELLER_SCOPE',
    async run({ scope, requestedSellerId }) {
      // history is by product; asking for X's product with S's scope must find nothing
      return (await listingsService.history(scope, requestedSellerId === 'X' ? 'p-X' : 'p-S')).map((v) => v.sellerId);
    },
  },
  {
    op: 'listingsService.listProducts',
    kind: 'list',
    scoping: 'SELLER_SCOPE',
    async run({ scope, requestedSellerId }) {
      // R2.2: the seller's own product list takes no requested id at all; asked "for X" it must still show none of X's rows
      const ids = (await listingsService.listProducts(scope)).products.map((p) => db.ess_products.find((r) => r.id === p.productId)!.seller_id as string);
      return requestedSellerId ? ids.filter((id) => id === requestedSellerId) : ids;
    },
  },
  {
    op: 'listingsService.getProductSummary',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      await (listingsService.getProductSummary as any)(scope, `p-${targetSellerId}`, smuggled);
    },
  },
  {
    op: 'listingsService.getRevision',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      await (listingsService.getRevision as any)(scope, revOf(targetSellerId).id, smuggled);
    },
  },
  {
    op: 'listingsService.editDraft',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      const rev = revOf(targetSellerId);
      await (listingsService.editDraft as any)(staffListingActor(actor), scope, rev.id, { price: 1700 }, rev.updated_at, smuggled);
    },
  },
  {
    op: 'listingsService.submit',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      await (listingsService.submit as any)(staffListingActor(actor), scope, revOf(targetSellerId).id, smuggled);
    },
  },
  {
    op: 'listingsService.withdraw',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      await (listingsService.withdraw as any)(staffListingActor(actor), scope, revOf(targetSellerId).id, smuggled);
    },
  },
  {
    op: 'listingsService.setStock',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      await (listingsService.setStock as any)(staffListingActor(actor), scope, `p-${targetSellerId}`, 3, smuggled);
    },
  },
  {
    op: 'listingsService.setPublished',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      await (listingsService.setPublished as any)(staffListingActor(actor), scope, `p-${targetSellerId}`, false, smuggled);
    },
  },
  {
    op: 'listingsService.createNewDraft',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      // the seller id in the body only narrows the scope: another seller's id is "not found"
      await (listingsService.createNewDraft as any)(staffListingActor(actor), scope, { sellerId: targetSellerId, payload: { name: 'New AC', price: 30000 } }, smuggled);
    },
  },
  {
    op: 'listingsService.createChangeDraft',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      await (listingsService.createChangeDraft as any)(staffListingActor(actor), scope, `p-${targetSellerId}`, { price: 1600 }, smuggled);
    },
  },
  {
    op: 'sellersService.update',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      await (sellersService.update as any)(adminActor, scope, targetSellerId, { tradeName: 'Renamed' }, {}, smuggled);
    },
  },
  {
    op: 'sellersService.recordVerification',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      await (sellersService.recordVerification as any)(
        adminActor,
        scope,
        targetSellerId,
        { portalStatus: 'ACTIVE', legalNameSeen: 'Seen Ltd', phoneConfirmedVia: 'Call to owner' },
        smuggled,
      );
    },
  },
  {
    op: 'sellersService.changeStatus',
    kind: 'single',
    scoping: 'SELLER_SCOPE',
    async run({ scope, targetSellerId, smuggled }) {
      makeOutside(targetSellerId); // ESS (first party) never changes status
      await (sellersService.changeStatus as any)(adminActor, scope, targetSellerId, 'SUSPENDED', 'Test suspension', smuggled);
    },
  },
  // Later tasks append here.
];

/**
 * Actions on seller data that only ESS staff may take, never a seller login (R2). The sellers and listings entries refuse a
 * SELLER scope (or a non-admin actor) before reading or writing anything; the tests below prove it.
 * The sellerUsersService entries are different: they take no scope or actor check of their own. Only their ESS Admin
 * routes (requireEssRole ESS_ADMIN) protect them, so they must never be called from a seller route. (invite and reissue
 * are not matched by OPERATION_NAME, but the same holds for them.)
 */
const STAFF_ONLY: Record<string, string> = {
  'sellersService.create': 'adds a seller: requireStaffScope refuses a SELLER scope (403) before any read or write',
  'sellersService.createFromRequest': 'adds a seller from a dealer request: requireStaffScope refuses a SELLER scope (403) first',
  'enquiriesService.removeCustomer': "ESS staff hide a customer from a seller's view: requireStaffScope refuses a SELLER scope (403) first",
  'listingsService.approve': 'ESS Admin decides what goes live: refused for any actor without ESS_ADMIN (403) before the RPC',
  'listingsService.reject': 'ESS Admin decides what goes live: refused for any actor without ESS_ADMIN (403) before the RPC',
  'listingsService.closeDraft': "ESS Admin closes a seller's unsent draft: refused for any actor without ESS_ADMIN (403) before any read or write",
  'sellerChangeRequestsService.listForStaff': "every seller's requests, for ESS Admin: requireStaffScope refuses a SELLER scope (403) first",
  'sellerChangeRequestsService.apply': 'ESS Admin decides a request: requireStaffScope refuses a SELLER scope (403) before any read or write',
  'sellerChangeRequestsService.reject': 'ESS Admin decides a request: requireStaffScope refuses a SELLER scope (403) before any read or write',
  'sellerUsersService.list': 'seller logins (R2.1): reached only by the ESS Admin route (requireEssRole ESS_ADMIN); the seller id is the path id, never a seller login',
  'sellerUsersService.revoke': 'seller logins (R2.1): ESS Admin route only; the user must belong to the path seller (another seller is a 404, sellerUsers.test.ts)',
};

/**
 * Creates that take no scope and no record id: the only seller id there is comes from the session's seller actor, so no
 * other seller can be named. Proven by the test below.
 */
const SESSION_SELLER_ONLY: Record<string, string> = {
  'sellerChangeRequestsService.createChangeRequest': "writes a request for the session's own seller",
};

/** Private helpers that write a row a public method has already loaded inside the caller's scope. */
const INTERNAL_HELPERS: Record<string, string> = {
  'sellersService.save': 'writes a seller row already loaded by update/changeStatus through load(scope, id)',
  'listingsService.save': 'writes a revision already loaded by editDraft/submit/withdraw/closeDraft through load(scope, id)',
};

/**
 * Operations that read or write seller-owned data but cannot be scope-tested yet. Each names the task
 * that gives it a SellerScope (and then moves it into MATRIX).
 */
const PENDING_SCOPE: Record<string, string> = {
  'essAdminService.listProducts':
    'staff list every seller\'s products (R1 staff scope is ALL); no SellerScope parameter yet (Task 6 only added pendingRevision). It moves into MATRIX when it takes (scope, requestedSellerId?).',
};

/** Matching method names that do not touch seller-owned data, with the reason. */
const NOT_SELLER_DATA: Record<string, string> = {
  'essAdminService.listContent': 'website content blocks',
  'essAdminService.getContent': 'website content blocks',
  'essAdminService.getCatalogDisplay': 'service catalogue display (PYS services and AMC plans)',
  'essAdminService.getPrices': 'prices of PYS services and AMC plans (not seller data)',
  'essAdminService.listAreas': 'service areas',
  'essAdminService.listUsers': 'ESS role grants',
  'essSiteService.listProducts': 'public customer read: no seller scope; filtered by isSellable (F1)',
  'essSiteService.getProduct': 'public customer read: no seller scope; filtered by isSellable (F1)',
  'essSiteService.getContent': 'published website content',
  'essSiteService.listServiceAreas': 'service areas',
  'sellersService.getRequestPrefill': 'ESS Admin only; reads one dealer request (web_intakes) by its own id for the "Create seller" form. It reads a web_intakes row and only checks whether a seller was already created from it (an existence test on sellers.created_from_intake_id); it returns no seller fields, takes no seller id and writes nothing, so it has no SellerScope (createFromRequest is a create, like create, and is not an operation of the guard)',
  'listingsService.setDisplayOrder': 'ESS Admin only (where a product sits on the website): never a seller operation, so it takes no SellerScope',
  'essAdminService.saveDraft': 'website content blocks',
  'essAdminService.publish': 'website content blocks',
  'essAdminService.updateCatalogDisplay': 'service catalogue display (PYS services and AMC plans)',
  'essAdminService.updateServicePrice': 'prices of PYS services (not seller data)',
  'essAdminService.updateAmcPrice': 'prices of PYS AMC plans (not seller data)',
  'essAdminService.upsertArea': 'service areas',
  'essAdminService.deleteArea': 'service areas',
  'essAdminService.grantRole': 'ESS role grants',
  'essAdminService.revokeRole': 'ESS role grants',
  'essSiteService.recordFailure': 'public tracking: counts failed look-ups per key hash (rate limit), no seller data',
};

/** Every service instance the guard inspects. Marketplace services (Task 5a onward) must be added here. */
const SERVICES: Record<string, object> = { enquiriesService, essAdminService, essSiteService, sellersService, listingsService, sellerUsersService, sellerActivityService, sellerNotificationsService, sellerChangeRequestsService, sellerInsightsService };

const OPERATION_NAME = /^(list|get|history|edit|submit|withdraw|set|quote|close|handover|create|update|record|change|approve|reject|delete|upsert|grant|revoke|save|publish)/;

/* ------------------------------------------------------------------ tests */
const SCOPE_S: SellerScope = { kind: 'SELLER', sellerId: 'S' };

beforeEach(() => {
  installDb();
  vi.spyOn(outboxService, 'enqueue').mockResolvedValue(undefined as any);
});
afterEach(() => vi.restoreAllMocks());

describe('seller scope matrix', () => {
  const lists = MATRIX.filter((r) => r.kind === 'list');
  const singles = MATRIX.filter((r) => r.kind === 'single');

  describe('(a) with no requested id an operation touches only the scope\'s rows', () => {
    it.each(lists.map((r) => [r.op, r] as const))('%s', async (_op, row) => {
      const ids = (await row.run({ scope: SCOPE_S, targetSellerId: 'S', smuggled: {} })) as string[];
      expect(ids.length).toBeGreaterThan(0);
      expect(new Set(ids)).toEqual(new Set(['S']));
      expect(touched.read.every((id) => id === 'S')).toBe(true);
      expect(touched.written).toEqual([]);
    });
    it.each(singles.map((r) => [r.op, r] as const))('%s', async (_op, row) => {
      await row.run({ scope: SCOPE_S, targetSellerId: 'S', smuggled: {} });
      expect(touched.read.length + touched.written.length).toBeGreaterThan(0);
      expect([...touched.read, ...touched.written].every((id) => id === 'S')).toBe(true);
    });
  });

  describe('(b) another seller\'s records are out of reach', () => {
    const scoped = lists.filter((r) => r.scoping === 'SELLER_SCOPE');
    if (scoped.length > 0) {
      it.each(scoped.map((r) => [r.op, r] as const))('%s with requested id X returns []', async (_op, row) => {
        expect(await row.run({ scope: SCOPE_S, requestedSellerId: 'X', targetSellerId: 'S', smuggled: {} })).toEqual([]);
      });
    }
    it.each(singles.map((r) => [r.op, r] as const))('%s on a record of X → NotFoundError, X unchanged', async (_op, row) => {
      handOverAll(); // so the 404 comes from the scope, not from a line that was never handed over
      const before = structuredClone(db.web_intake_items.filter((r) => r.seller_id === 'X'));
      await expect(row.run({ scope: SCOPE_S, requestedSellerId: 'X', targetSellerId: 'X', smuggled: {} })).rejects.toBeInstanceOf(NotFoundError);
      expect(db.web_intake_items.filter((r) => r.seller_id === 'X')).toEqual(before);
      expect(touched.written).toEqual([]);
    });
  });

  describe('(c) a sellerId in the body or query is ignored (service layer; route layer arrives in R2)', () => {
    it.each(MATRIX.map((r) => [r.op, r] as const))('%s', async (_op, row) => {
      const ids = await row.run({ scope: SCOPE_S, targetSellerId: 'S', smuggled: { sellerId: 'X', seller_id: 'X' } });
      if (row.kind === 'list') expect(new Set(ids as string[])).toEqual(new Set(['S']));
      expect([...touched.read, ...touched.written].every((id) => id === 'S')).toBe(true);
      expect(db.web_intake_items.every((r) => r.seller_id === (r.id.startsWith('line-S') ? 'S' : 'X'))).toBe(true);
    });
  });

  it('implicit rows name the task that moves them to SellerScope', () => {
    for (const r of MATRIX.filter((m) => m.scoping === 'IMPLICIT_FIRST_PARTY')) expect(r.until, r.op).toMatch(/^Task \d+/);
  });
});

describe('sellersService with the staff scope (ALL)', () => {
  const ALL: SellerScope = { kind: 'ALL' };
  it('sees every seller; a requested id only narrows', async () => {
    expect((await sellersService.list(ALL)).map((v) => v.id).sort()).toEqual(['S', 'X']);
    expect((await sellersService.list(ALL, 'X')).map((v) => v.id)).toEqual(['X']);
    expect((await sellersService.get(ALL, 'X')).id).toBe('X');
  });
  it('a SELLER scope never reads another seller, even when asked by id', async () => {
    expect((await sellersService.list(SCOPE_S, 'X')).length).toBe(0);
    expect((await sellersService.list(SCOPE_S)).map((v) => v.id)).toEqual(['S']);
    await expect(sellersService.get(SCOPE_S, 'X')).rejects.toBeInstanceOf(NotFoundError);
    expect(touched.read.every((id) => id === 'S')).toBe(true);
    expect(touched.written).toEqual([]);
  });
});

describe('staff-only actions refuse a seller login before touching anything', () => {
  const input = { sellerCode: 'NEW1', legalName: 'New Ltd' };
  it('sellersService.create with a SELLER scope → ForbiddenError, nothing read or written', async () => {
    await expect(sellersService.create(adminActor, SCOPE_S, input, { confirmDuplicateGstin: false })).rejects.toBeInstanceOf(ForbiddenError);
    expect(db.sellers).toHaveLength(2);
    expect(touched).toEqual({ read: [], written: [] });
  });
  it('sellersService.createFromRequest with a SELLER scope → ForbiddenError, nothing read or written', async () => {
    await expect(sellersService.createFromRequest(adminActor, SCOPE_S, 'intake-1', input, { confirmDuplicateGstin: false })).rejects.toBeInstanceOf(ForbiddenError);
    expect(db.sellers).toHaveLength(2);
    expect(touched).toEqual({ read: [], written: [] });
  });
  it('enquiriesService.removeCustomer with a SELLER scope → ForbiddenError, nothing read or written', async () => {
    await expect(enquiriesService.removeCustomer(staffListingActor(actor), SCOPE_S, 'line-S1')).rejects.toBeInstanceOf(ForbiddenError);
    expect(touched).toEqual({ read: [], written: [] });
  });
  it('listingsService.approve / reject by a non-admin actor → ForbiddenError, nothing written', async () => {
    await expect(listingsService.approve(actor, 'rev-X', 'R-X-1')).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listingsService.reject(actor, 'rev-X', 'No', 'R-X-1')).rejects.toBeInstanceOf(ForbiddenError);
    expect(touched.written).toEqual([]);
  });
  it('sellerChangeRequestsService listForStaff / apply / reject with a SELLER scope → ForbiddenError, nothing read or written', async () => {
    db.seller_change_requests = [{ id: 'req-X', seller_id: 'X', status: 'PENDING', payload: {}, base: {} }];
    await expect(sellerChangeRequestsService.listForStaff(adminActor, SCOPE_S, 'PENDING', 1)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(sellerChangeRequestsService.apply(adminActor, SCOPE_S, 'req-X', { confirmDuplicateGstin: false })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(sellerChangeRequestsService.reject(adminActor, SCOPE_S, 'req-X', 'No')).rejects.toBeInstanceOf(ForbiddenError);
    expect(touched).toEqual({ read: [], written: [] });
  });
  it('every STAFF_ONLY entry names a real method', () => {
    for (const op of Object.keys(STAFF_ONLY)) {
      const [svc, m] = op.split('.');
      expect(typeof (SERVICES[svc] as any)?.[m], op).toBe('function');
    }
  });
});

describe('creates for the session\'s own seller', () => {
  it('createChangeRequest reads and writes only the actor\'s seller, whatever the changes object also holds', async () => {
    const sellerActor = { sellerId: 'S', profileId: 'person' };
    await sellerChangeRequestsService.createChangeRequest(sellerActor as any, { tradeName: 'Renamed', sellerId: 'X', seller_id: 'X' } as any);
    expect(db.seller_change_requests.map((r) => [r.seller_id, r.payload])).toEqual([['S', { tradeName: 'Renamed' }]]);
    expect([...touched.read, ...touched.written].every((id) => id === 'S')).toBe(true);
  });
});

describe('scope matrix guard', () => {
  const methodsOf = (obj: object) =>
    Object.getOwnPropertyNames(Object.getPrototypeOf(obj)).filter(
      (k) => k !== 'constructor' && typeof (obj as any)[k] === 'function',
    );
  const covered = new Set([
    ...MATRIX.map((r) => r.op),
    ...Object.keys(PENDING_SCOPE),
    ...Object.keys(NOT_SELLER_DATA),
    ...Object.keys(STAFF_ONLY),
    ...Object.keys(INTERNAL_HELPERS),
    ...Object.keys(SESSION_SELLER_ONLY),
  ]);

  it('every list / single-record method of a registered service is in the matrix, pending, or not seller data', () => {
    const missing: string[] = [];
    for (const [name, svc] of Object.entries(SERVICES)) {
      for (const m of methodsOf(svc)) if (OPERATION_NAME.test(m) && !covered.has(`${name}.${m}`)) missing.push(`${name}.${m}`);
    }
    expect(missing).toEqual([]);
  });

  it('no entry names a method that does not exist (stale rows fail)', () => {
    const stale = [...covered].filter((op) => {
      const [svc, m] = op.split('.');
      return !SERVICES[svc] || typeof (SERVICES[svc] as any)[m] !== 'function';
    });
    expect(stale).toEqual([]);
  });

  it('an operation is in only one of MATRIX, PENDING_SCOPE, NOT_SELLER_DATA, STAFF_ONLY, INTERNAL_HELPERS', () => {
    const all = [
      ...MATRIX.map((r) => r.op),
      ...Object.keys(PENDING_SCOPE),
      ...Object.keys(NOT_SELLER_DATA),
      ...Object.keys(STAFF_ONLY),
      ...Object.keys(INTERNAL_HELPERS),
      ...Object.keys(SESSION_SELLER_ONLY),
    ];
    expect(all.length).toBe(new Set(all).size);
  });

  it('every marketplace *.service.ts module is registered in SERVICES', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '../src/services/marketplace');
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.service.ts')) : [];
    const registered = Object.keys(SERVICES).map((s) => s.replace(/Service$/, '').toLowerCase());
    const unregistered = files.filter((f) => !registered.includes(f.replace(/\.service\.ts$/, '').toLowerCase()));
    expect(unregistered).toEqual([]);
  });
});
