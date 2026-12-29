import { getSupabaseClient } from '../../lib/supabase.js';
import { AppError, BadRequestError, ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { logActivity } from '../audit.service.js';
import { outboxService } from '../outbox.service.js';
import type { EnquiryCloseReason } from '../../validators/ess.validator.js';
// Types only: listings.service imports essAdmin.service, which imports this module.
import type { ListingActor } from './listings.service.js';
import { applySellerFilter, assertInScope, requireStaffScope, resolveSellerFilter, type SellerScope } from './scope.js';
import { actorKind } from './sellerUsers.service.js';
import { dueState, type DueState } from './workingDays.js';
import { canClose, canHandover, canQuote, canTransition, OPEN_LINE_STATUSES } from './lineRules.js';
import { buildHandoverText, handoverCustomer, handoverIncludesEmail, type HandoverCustomer } from './handover.js';

/**
 * S14: the AC enquiry work (list, price, close, hand-over, note), one service for ESS staff and sellers.
 * The caller gives the scope and the actor; neither is ever taken from a request body.
 */

/** AC enquiry lines a seller works on: waiting for a price, priced, then sold / not taken. */
const ENQUIRY_LINE_STATUSES = ['QUOTE_PENDING', 'QUOTED', 'FULFILLED', 'CANCELLED'];

const ENQUIRY_CHANGED = 'This enquiry changed, reload it.';

/** Final: no action moves a line out of these, so a line stamped as "customer removed" cannot be worked on again. */
const CLOSED_LINE_STATUSES = ['FULFILLED', 'CANCELLED'];

/** An identical save queues a missing price email only this soon after the price was saved. */
const REQUEUE_WINDOW_MS = 24 * 3600_000;

/** A seller's price can be emailed this often in 24 hours: the first price and 3 changes. */
const PRICE_EMAIL_LIMIT = 4;
const PRICE_EMAIL_WINDOW_MS = 24 * 3600_000;

/** The database limit of web_intake_items.close_note. */
const CLOSE_NOTE_MAX = 500;

/**
 * A seller's close note goes under an earlier (staff) note, never over it. Only the seller's part is shortened; with no
 * room left the old note stays alone. Counted in characters, as the database counts them.
 */
function addSellerNote(old: string | null, note: string): string {
  if (!old) return note;
  const head = `${old}\nSeller: `;
  const room = CLOSE_NOTE_MAX - [...head].length;
  return room > 0 ? head + [...note].slice(0, room).join('') : old;
}

const ENQUIRY_LINE_COLUMNS =
  'id, intake_id, line_no, seller_id, item_name, product_id, quantity, notes, line_status, price_snapshot, quote_total, quote_note, quoted_at, quoted_via, ' +
  'seller_notified_at, seller_notified_by, close_reason, close_note, customer_removed_at, created_at';
const ENQUIRY_INTAKE_COLUMNS =
  'id, intake_number, tracking_code, kind, status, contact_name, contact_phone, contact_email, area, address_line, city, pincode, message, created_at, reviewed_at, privacy_notice_version';
const SELLER_COLUMNS = 'id, seller_code, legal_name, trade_name, is_first_party, status';

/*
 * The seller area asks only for what it may answer with: no tracking code, landmark, staff note or staff id.
 * The street line and email are read for handoverCustomer, which decides whether any of them goes out.
 */
const SELLER_LINE_COLUMNS =
  'id, item_name, product_id, quantity, notes, line_status, price_snapshot, quote_total, quote_note, quoted_at, quoted_via, seller_notified_at, close_reason, customer_removed_at';
const SELLER_INTAKE_COLUMNS =
  'intake_number, kind, status, contact_name, contact_phone, contact_email, area, address_line, city, pincode, message, created_at, reviewed_at, privacy_notice_version';

export type SellerEnquiryTab = 'waiting' | 'sent' | 'closed';
const SELLER_TAB_STATUSES: Record<SellerEnquiryTab, string[]> = {
  waiting: ['QUOTE_PENDING'],
  sent: ['QUOTED'],
  closed: ['FULFILLED', 'CANCELLED'],
};
const SELLER_PAGE_SIZE = 20;

interface SellerRow {
  id: string;
  seller_code: string;
  legal_name: string;
  trade_name: string | null;
  is_first_party: boolean;
  status: string;
}
interface EnquiryLineRow {
  id: string;
  intake_id: string;
  seller_id: string | null;
  line_status: string;
  seller_notified_at: string | null;
  quote_total: number | string | null;
  quote_note: string | null;
  close_note: string | null;
  /** Exactly as the database returned it: the price update matches on it. */
  quoted_at: string | null;
}
const sellerSummary = (s: SellerRow) => ({
  id: s.id,
  code: s.seller_code,
  name: s.trade_name || s.legal_name,
  isFirstParty: Boolean(s.is_first_party),
  status: s.status,
});

export interface EnquiryLine {
  lineId: string;
  intakeNumber: string;
  trackingCode: string;
  receivedAt: string;
  productId: string | null;
  productName: string;
  quantity: number;
  notes: string | null;
  status: string;
  listedPrice: number | null;
  quote: { total: number; note: string | null; at: string | null } | null;
  quotedVia: 'STAFF' | 'SELLER' | null;
  seller: { id: string; code: string; name: string; isFirstParty: boolean; status: string };
  sellerNotifiedAt: string | null;
  /** How the seller got it: AUTO at approval (no staff name stored), STAFF by hand, null while not sent. */
  sellerNotifiedVia: 'STAFF' | 'AUTO' | null;
  /** Open lines: when the wait began (PYS approval for a line waiting for a price, the price time for a priced line). */
  waitingSince: string | null;
  due: DueState;
  closeReason: EnquiryCloseReason | null;
  /** A chase note while open; the close note once closed. */
  closeNote: string | null;
  /** When ESS removed the customer from the seller's view; staff keep seeing the customer. */
  customerRemovedAt: string | null;
  customer: { name: string; phone: string; email: string | null; area: string | null; city: string | null; pincode: string | null; message: string | null };
}

/** One enquiry line as its seller sees it. A separate shape from EnquiryLine, so a new staff field never reaches sellers. */
export interface SellerEnquiryLine {
  lineId: string;
  intakeNumber: string;
  receivedAt: string;
  /** When the line was handed to the seller. */
  sentAt: string;
  productId: string | null;
  productName: string;
  quantity: number;
  notes: string | null;
  status: string;
  listedPrice: number | null;
  quote: { total: number; note: string | null; at: string; via: 'STAFF' | 'SELLER' | null } | null;
  /** Only while the line waits for a price. */
  priceDueAt: string | null;
  /** OVERDUE or ESCALATE. */
  late: boolean;
  closeReason: EnquiryCloseReason | null;
  /** ESS removed the customer's details (D-SOLD): customer, notes and quote.note are null for good. */
  customerRemoved: boolean;
  /** null when not taken (D-CLOSED: the details disappear at once) or removed. */
  customer: HandoverCustomer | null;
}

/** A handed-over line is never ESS's own (no seller users there), so the outside seller's deadlines apply. */
const sellerDue = (r: any, intake: any, nowIso: string) =>
  dueState(
    { approvedAt: intake.reviewed_at ?? intake.created_at, sellerNotifiedAt: r.seller_notified_at, status: r.line_status, isFirstParty: false },
    nowIso,
  );

function dbFail(action: string, error: { code?: string; message?: string }): never {
  if (error.code === '23505') throw new ConflictError(`Could not ${action}: it already exists`);
  if (error.code === '23514' || error.code === '22P02' || error.code === '23502') {
    throw new BadRequestError(`Could not ${action}: some values are not valid`);
  }
  throw new Error(`Failed to ${action}: ${error.message}`);
}

const profileOf = (actor: ListingActor) => (actor.kind === 'STAFF' ? actor.staff.profileId : actor.seller.profileId);

/**
 * A seller write carries the session's seller id. A staff write carries the line's seller only once that seller has the
 * enquiry (handed over): before that the seller must not learn of it from their activity page.
 */
const activityActor = (actor: ListingActor, line: { seller_id: string | null; seller_notified_at: string | null }) => ({
  actorProfileId: profileOf(actor),
  ...(actor.kind === 'SELLER'
    ? { actorKind: 'SELLER' as const, sellerId: actor.seller.sellerId }
    : { actorKind: actorKind(actor.staff), ...(line.seller_notified_at && line.seller_id ? { sellerId: line.seller_id } : {}) }),
});

/** One email event per saved price: the key is the line and the moment the price was saved. */
const quoteEventKey = (lineId: string, quotedAt: string) => `enquiry-quote:${lineId}:${new Date(quotedAt).toISOString()}`;

/** `expected` is the price time the person's page showed (null: no price yet). The same instant in any ISO form matches. */
const sameInstant = (expected: string | null, actual: string | null) =>
  expected === null || actual === null ? expected === actual : Date.parse(expected) === Date.parse(actual);

class EnquiriesService {
  /* ------------------------------------------------------------ AC enquiries (hand-over, price, close) */

  /**
   * Approved AC enquiry lines in the scope, newest first, with the customer to call and each line's deadlines.
   * R1 staff pass the staff scope (every seller); `requestedSellerId` (the `sellerId` query) can only narrow it.
   */
  async listEnquiries(_actor: ListingActor, scope: SellerScope, filter: { requestedSellerId?: string } = {}): Promise<EnquiryLine[]> {
    let q: any = getSupabaseClient()
      .from('web_intake_items')
      .select(`${ENQUIRY_LINE_COLUMNS}, intake:web_intakes!inner(${ENQUIRY_INTAKE_COLUMNS})`)
      .eq('item_type', 'PRODUCT')
      .eq('intake.status', 'APPROVED')
      .in('line_status', ENQUIRY_LINE_STATUSES);
    q = applySellerFilter<any>(q, resolveSellerFilter(scope, filter.requestedSellerId));
    if (q === null) return [];
    const { data, error } = await q.order('created_at', { ascending: false }).limit(200);
    if (error) dbFail('load AC enquiries', error);
    const rows = ((data ?? []) as any[])
      .map((r) => ({ r, intake: Array.isArray(r.intake) ? r.intake[0] : r.intake }))
      .filter(({ intake }) => intake && intake.status === 'APPROVED');
    const sellers = await this.sellersById(rows.map(({ r }) => r.seller_id));
    const nowIso = new Date().toISOString();
    return rows.map(({ r, intake }) => {
      const seller = sellers.get(r.seller_id);
      if (!seller) throw new Error(`Failed to load AC enquiries: seller missing for line ${r.id}`);
      const approvedAt: string = intake.reviewed_at ?? r.created_at ?? intake.created_at;
      return {
        lineId: r.id,
        intakeNumber: intake.intake_number,
        trackingCode: intake.tracking_code,
        receivedAt: intake.created_at,
        productId: r.product_id ?? null,
        productName: r.item_name,
        quantity: r.quantity,
        notes: r.notes ?? null,
        status: r.line_status,
        listedPrice: r.price_snapshot?.total ?? null,
        quote: r.quote_total != null ? { total: Number(r.quote_total), note: r.quote_note ?? null, at: r.quoted_at ?? null } : null,
        quotedVia: r.quoted_via ?? null,
        seller: sellerSummary(seller),
        sellerNotifiedAt: r.seller_notified_at ?? null,
        sellerNotifiedVia: r.seller_notified_at ? (r.seller_notified_by ? 'STAFF' : 'AUTO') : null,
        waitingSince: r.line_status === 'QUOTE_PENDING' ? approvedAt : r.line_status === 'QUOTED' ? r.quoted_at ?? null : null,
        due: dueState({ approvedAt, sellerNotifiedAt: r.seller_notified_at ?? null, status: r.line_status, isFirstParty: seller.is_first_party }, nowIso),
        closeReason: r.close_reason ?? null,
        closeNote: r.close_note ?? null,
        customerRemovedAt: r.customer_removed_at ?? null,
        customer: {
          name: intake.contact_name,
          phone: intake.contact_phone,
          email: intake.contact_email ?? null,
          area: intake.area ?? null,
          city: intake.city ?? null,
          pincode: intake.pincode ?? null,
          message: intake.message ?? null,
        },
      };
    });
  }

  /**
   * The seller area's list: handed-over lines of approved enquiries, one tab at a time. Waiting is oldest hand-over
   * first, sent and closed newest first.
   */
  async listSellerEnquiries(
    scope: SellerScope,
    query: { tab: SellerEnquiryTab; page?: number },
  ): Promise<{ enquiries: SellerEnquiryLine[]; page: number; hasMore: boolean }> {
    const page = query.page ?? 1;
    const q: any = this.handedOverLines(scope, `${SELLER_LINE_COLUMNS}, intake:web_intakes!inner(${SELLER_INTAKE_COLUMNS})`, SELLER_TAB_STATUSES[query.tab]);
    if (q === null) return { enquiries: [], page, hasMore: false };
    const from = (page - 1) * SELLER_PAGE_SIZE;
    // One row more than a page holds, to know whether there is a next one.
    const { data, error } = await q
      .order('seller_notified_at', { ascending: query.tab === 'waiting' })
      .order('id', { ascending: true })
      .range(from, from + SELLER_PAGE_SIZE);
    if (error) dbFail('load your enquiries', error);
    const rows = (data ?? []) as any[];
    const nowIso = new Date().toISOString();
    const enquiries = rows.slice(0, SELLER_PAGE_SIZE).map((r): SellerEnquiryLine => {
      const intake = Array.isArray(r.intake) ? r.intake[0] : r.intake;
      const due = sellerDue(r, intake, nowIso);
      // D-CLOSED: not taken hides the customer at once. D-SOLD: so does a removal by ESS. Free text can name them too.
      const removed = r.customer_removed_at != null;
      const hidden = removed || r.line_status === 'CANCELLED';
      return {
        lineId: r.id,
        intakeNumber: intake.intake_number,
        receivedAt: intake.created_at,
        sentAt: r.seller_notified_at,
        productId: r.product_id ?? null,
        productName: r.item_name,
        quantity: r.quantity,
        notes: hidden ? null : r.notes ?? null,
        status: r.line_status,
        listedPrice: r.price_snapshot?.total ?? null,
        quote: r.quote_total != null ? { total: Number(r.quote_total), note: hidden ? null : r.quote_note ?? null, at: r.quoted_at, via: r.quoted_via ?? null } : null,
        priceDueAt: r.line_status === 'QUOTE_PENDING' ? due.priceDueAt : null,
        late: due.flag === 'OVERDUE' || due.flag === 'ESCALATE',
        closeReason: r.close_reason ?? null,
        customerRemoved: removed,
        customer: hidden ? null : handoverCustomer(intake),
      };
    });
    return { enquiries, page, hasMore: rows.length > SELLER_PAGE_SIZE };
  }

  /** Lines waiting for this seller's price; overdue and escalated are the late ones among them. No customer data. */
  async sellerEnquiryCounts(scope: SellerScope): Promise<{ waiting: number; overdue: number; escalated: number }> {
    const counts = { waiting: 0, overdue: 0, escalated: 0 };
    const q: any = this.handedOverLines(scope, 'line_status, seller_notified_at, intake:web_intakes!inner(status, reviewed_at, created_at)', SELLER_TAB_STATUSES.waiting);
    if (q === null) return counts;
    const { data, error } = await q.limit(1000);
    if (error) dbFail('count your enquiries', error);
    const nowIso = new Date().toISOString();
    for (const r of (data ?? []) as any[]) {
      const { flag } = sellerDue(r, Array.isArray(r.intake) ? r.intake[0] : r.intake, nowIso);
      counts.waiting += 1;
      if (flag === 'OVERDUE') counts.overdue += 1;
      else if (flag === 'ESCALATE') counts.escalated += 1;
    }
    return counts;
  }

  /** AC lines in the scope that were handed over, of approved enquiries: everything a seller may ever read. */
  private handedOverLines(scope: SellerScope, columns: string, statuses: string[]) {
    const q: any = getSupabaseClient()
      .from('web_intake_items')
      .select(columns)
      .eq('item_type', 'PRODUCT')
      .eq('intake.status', 'APPROVED')
      .in('line_status', statuses)
      .not('seller_notified_at', 'is', null);
    return applySellerFilter<any>(q, resolveSellerFilter(scope));
  }

  private async sellersById(ids: Array<string | null | undefined>): Promise<Map<string, SellerRow>> {
    const unique = [...new Set(ids.filter((v): v is string => typeof v === 'string' && v !== ''))];
    if (unique.length === 0) return new Map();
    const { data, error } = await getSupabaseClient().from('sellers').select(SELLER_COLUMNS).in('id', unique);
    if (error) dbFail('load the sellers', error);
    return new Map(((data ?? []) as SellerRow[]).map((s) => [s.id, s]));
  }

  /**
   * One AC line plus its enquiry and seller. Unknown, service or out-of-scope lines are 404 (never 403), and for a
   * seller scope so is a line that was never handed over; a line whose enquiry PYS has not approved is 409. The marketplace switch and the product's publish state are never
   * looked at: an approved line keeps its workflow whatever happens to either.
   */
  private async loadEnquiryLine(scope: SellerScope, lineId: string): Promise<{ line: EnquiryLineRow; intake: any; seller: SellerRow }> {
    const { data, error } = await getSupabaseClient()
      .from('web_intake_items')
      .select(`${ENQUIRY_LINE_COLUMNS}, intake:web_intakes(${ENQUIRY_INTAKE_COLUMNS})`)
      .eq('id', lineId)
      .eq('item_type', 'PRODUCT')
      .maybeSingle();
    if (error) dbFail('load the enquiry', error);
    if (!data) throw new NotFoundError('Enquiry not found');
    const row = data as unknown as EnquiryLineRow & { intake: any };
    // One answer for another seller's line, a line never handed over and an unknown id: the message must not tell them apart.
    if (scope.kind === 'SELLER' && (row.seller_id !== scope.sellerId || !row.seller_notified_at)) throw new NotFoundError('Enquiry not found');
    assertInScope(scope, row.seller_id ?? '');
    const intake = Array.isArray(row.intake) ? row.intake[0] : row.intake;
    const seller = row.seller_id ? (await this.sellersById([row.seller_id])).get(row.seller_id) : undefined;
    if (!intake || !seller) throw new NotFoundError('Enquiry not found');
    if (intake.status !== 'APPROVED') throw new ConflictError('This enquiry is not approved yet or is already closed.');
    return { line: row, intake, seller };
  }

  /**
   * The seller's price for one AC line (per unit, GST included); the customer is emailed.
   * S08: a line already QUOTED can be re-priced; the customer then gets an "updated price" email
   * (owner decision D-07 b). Saving the same price and note again changes nothing and sends nothing, unless the email
   * event of that price is missing (it was saved but not queued): then it is queued now.
   * A save that would change something is a 409 if someone else saved a price, since the page was opened
   * (`expectedQuotedAt`) or during this call. An identical save changes nothing, so an old page may repeat it.
   * An outside seller's line needs the hand-over first; a suspended seller's line cannot be priced.
   * A seller (not staff) can have only PRICE_EMAIL_LIMIT prices of a line emailed in 24 hours.
   */
  async quoteEnquiry(
    actor: ListingActor,
    scope: SellerScope,
    lineId: string,
    input: { total: number; note?: string | null; expectedQuotedAt?: string | null },
  ): Promise<{ lineId: string; status: 'QUOTED'; updated: boolean; emailed: boolean }> {
    const { line, seller } = await this.loadEnquiryLine(scope, lineId);
    const rule = canQuote(line, seller);
    if (!rule.ok) throw new ConflictError(rule.message);
    const updated = line.line_status === 'QUOTED';
    const previousTotal = Number(line.quote_total);
    const note = input.note ?? null;
    if (updated && Number(line.quote_total) === input.total && (line.quote_note ?? null) === note) {
      const emailed = await this.queueMissingQuoteEvent(actor, line);
      return { lineId: line.id, status: 'QUOTED', updated: true, emailed };
    }
    // After the identical check: a retry after a failed email still holds the old price time.
    if (input.expectedQuotedAt !== undefined && !sameInstant(input.expectedQuotedAt, line.quoted_at ?? null)) {
      throw new ConflictError(ENQUIRY_CHANGED);
    }
    if (actor.kind === 'SELLER') await this.assertPriceChangeAllowed(line.id);
    const now = new Date().toISOString();
    let write: any = getSupabaseClient()
      .from('web_intake_items')
      .update({ line_status: 'QUOTED', quote_total: input.total, quote_note: note, quoted_at: now, quoted_by: profileOf(actor), quoted_via: actor.kind, updated_at: now })
      .eq('id', line.id)
      .eq('line_status', line.line_status);
    // Also the price time as read, so a price saved in between is never silently replaced.
    write = line.quoted_at == null ? write.is('quoted_at', null) : write.eq('quoted_at', line.quoted_at);
    const { data, error } = await write.select('id');
    if (error) dbFail('save the price', error);
    if (!data || data.length === 0) throw new ConflictError(ENQUIRY_CHANGED);
    await this.queueQuoteEvent(line, updated, now);
    await logActivity({
      ...activityActor(actor, line),
      action: updated ? 'ESS_ENQUIRY_REQUOTED' : 'ESS_ENQUIRY_QUOTED',
      entityType: 'WEB_INTAKE',
      entityId: line.intake_id,
      details: updated ? { lineId: line.id, total: input.total, previousTotal } : { lineId: line.id, total: input.total },
    });
    return { lineId: line.id, status: 'QUOTED', updated, emailed: true };
  }

  /** Counts every price email of the line, whoever saved the price: it is the customer's inbox that is protected. */
  private async assertPriceChangeAllowed(lineId: string): Promise<void> {
    const { data, error } = await getSupabaseClient()
      .from('outbound_events')
      .select('id')
      .eq('event_type', 'WEB_ENQUIRY_QUOTED')
      .eq('aggregate_type', 'WEB_INTAKE_ITEM')
      .eq('aggregate_id', lineId)
      .gte('created_at', new Date(Date.now() - PRICE_EMAIL_WINDOW_MS).toISOString())
      .limit(PRICE_EMAIL_LIMIT);
    if (error) dbFail('check the price changes', error);
    if ((data ?? []).length >= PRICE_EMAIL_LIMIT) {
      throw new AppError(409, 'PRICE_CHANGE_LIMIT', 'You changed this price 3 times today. Try again tomorrow or call ESS.');
    }
  }

  private async queueQuoteEvent(line: EnquiryLineRow, updated: boolean, quotedAt: string): Promise<void> {
    const version = new Date(quotedAt).toISOString();
    await outboxService.enqueue({
      eventType: 'WEB_ENQUIRY_QUOTED',
      aggregateType: 'WEB_INTAKE_ITEM',
      aggregateId: line.id,
      payload: { lineId: line.id, intakeId: line.intake_id, updated, version },
      idempotencyKey: quoteEventKey(line.id, quotedAt),
    });
  }

  /**
   * The price was saved but queueing its email failed: the same save again queues it, within 24 hours of the price.
   * The failed save logged no activity either, so it is logged here. Returns whether an event was queued.
   * Two retries at the same moment may both log a row; the unique event key still queues one email.
   */
  private async queueMissingQuoteEvent(actor: ListingActor, line: EnquiryLineRow): Promise<boolean> {
    const quotedAt = line.quoted_at;
    if (!quotedAt || !(Date.now() - Date.parse(quotedAt) < REQUEUE_WINDOW_MS)) return false;
    const { data, error } = await getSupabaseClient()
      .from('outbound_events')
      .select('idempotency_key')
      .eq('event_type', 'WEB_ENQUIRY_QUOTED')
      .eq('aggregate_type', 'WEB_INTAKE_ITEM')
      .eq('aggregate_id', line.id);
    if (error) dbFail('check the price email', error);
    const keys = ((data ?? []) as Array<{ idempotency_key: string | null }>).map((e) => e.idempotency_key);
    if (keys.includes(quoteEventKey(line.id, quotedAt))) return false;
    const updated = keys.length > 0; // an earlier price of this line was emailed, so this one is an "updated price"
    await this.queueQuoteEvent(line, updated, quotedAt);
    const total = Number(line.quote_total);
    await logActivity({
      ...activityActor(actor, line),
      action: updated ? 'ESS_ENQUIRY_REQUOTED' : 'ESS_ENQUIRY_QUOTED',
      entityType: 'WEB_INTAKE',
      entityId: line.intake_id,
      details: { lineId: line.id, total, requeued: true },
    });
    return true;
  }

  /**
   * Sold -> FULFILLED; not taken -> CANCELLED with a reason (and an optional note; a seller's never replaces a staff note). Not taken is allowed for a
   * suspended seller; sold only if the line is already QUOTED (R10-5 amended). Free-text notes are stored on the line only, never in the activity log.
   */
  async closeEnquiry(
    actor: ListingActor,
    scope: SellerScope,
    lineId: string,
    input: { result: 'SOLD' | 'NOT_TAKEN'; reason?: EnquiryCloseReason; note?: string | null },
  ): Promise<{ lineId: string; status: string }> {
    if (input.result === 'NOT_TAKEN' && !input.reason) throw new ValidationError('Choose why it was not taken');
    const { line, seller } = await this.loadEnquiryLine(scope, lineId);
    const rule = canClose(line, seller, input.result);
    if (!rule.ok) throw new ConflictError(rule.message);
    const status = input.result === 'SOLD' ? 'FULFILLED' : 'CANCELLED';
    const reason = input.result === 'NOT_TAKEN' ? input.reason ?? null : null;
    const patch: Record<string, unknown> = { line_status: status, close_reason: reason, updated_at: new Date().toISOString() };
    // A staff close note replaces an earlier chase note; a seller's is added to it.
    if (input.note != null && input.note !== '') patch.close_note = actor.kind === 'SELLER' ? addSellerNote(line.close_note, input.note) : input.note;
    const { data, error } = await getSupabaseClient()
      .from('web_intake_items')
      .update(patch)
      .eq('id', line.id)
      .eq('line_status', line.line_status)
      .select('id');
    if (error) dbFail('close the enquiry', error);
    if (!data || data.length === 0) throw new ConflictError(ENQUIRY_CHANGED);
    await logActivity({
      ...activityActor(actor, line),
      action: 'ESS_ENQUIRY_CLOSED',
      entityType: 'WEB_INTAKE',
      entityId: line.intake_id,
      details: { lineId: line.id, result: input.result, reason },
    });
    return { lineId: line.id, status };
  }

  /**
   * Staff sent the customer details to an outside seller (copy text pasted into WhatsApp/email). Marks every open
   * line of THAT seller in THAT enquiry as sent, once: a second call changes nothing. ESS lines need no hand-over.
   */
  async handoverEnquiry(
    actor: ListingActor,
    scope: SellerScope,
    lineId: string,
  ): Promise<{ lineId: string; alreadySent: boolean; sellerNotifiedAt: string; lineIds: string[] }> {
    const { line, seller } = await this.loadEnquiryLine(scope, lineId);
    const rule = canHandover(line, seller);
    if (!rule.ok) throw new ConflictError(rule.message);
    if (line.seller_notified_at) {
      return { lineId: line.id, alreadySent: true, sellerNotifiedAt: line.seller_notified_at, lineIds: [line.id] };
    }
    const now = new Date().toISOString();
    const patch = { seller_notified_at: now, seller_notified_by: profileOf(actor), updated_at: now };
    const supabase = getSupabaseClient();
    // 1. Guard the target line first: still the status we read and still not notified. Nothing else is written unless this wins.
    const { data: won, error: wonErr } = await supabase
      .from('web_intake_items')
      .update(patch)
      .eq('id', line.id)
      .eq('line_status', line.line_status)
      .is('seller_notified_at', null)
      .select('id');
    if (wonErr) dbFail('record the hand-over', wonErr);
    if (!won || won.length === 0) {
      // Lost a race. If someone else already handed it over that is the answer we wanted; otherwise tell staff to reload. No write either way.
      const { data: again, error: againErr } = await supabase.from('web_intake_items').select('id, seller_notified_at').eq('id', line.id).maybeSingle();
      if (againErr) dbFail('load the enquiry', againErr);
      const notifiedAt = (again as { seller_notified_at: string | null } | null)?.seller_notified_at;
      if (notifiedAt) return { lineId: line.id, alreadySent: true, sellerNotifiedAt: notifiedAt, lineIds: [line.id] };
      throw new ConflictError(ENQUIRY_CHANGED);
    }
    // 2. The siblings (same seller, same enquiry, open, not yet notified) get the same stamp.
    const { data: siblings, error } = await supabase
      .from('web_intake_items')
      .update(patch)
      .eq('intake_id', line.intake_id)
      .eq('seller_id', line.seller_id as string)
      .eq('item_type', 'PRODUCT')
      .in('line_status', [...OPEN_LINE_STATUSES])
      .is('seller_notified_at', null)
      .select('id');
    if (error) dbFail('record the hand-over', error);
    const ids = [line.id, ...((siblings ?? []) as Array<{ id: string }>).map((r) => r.id)];
    await logActivity({
      ...activityActor(actor, { ...line, seller_notified_at: now }),
      action: 'ESS_ENQUIRY_HANDED_OVER',
      entityType: 'WEB_INTAKE',
      entityId: line.intake_id,
      details: { lineId: line.id, sellerId: line.seller_id, lineCount: ids.length },
    });
    return { lineId: line.id, alreadySent: false, sellerNotifiedAt: now, lineIds: ids };
  }

  /**
   * After a sale, ESS hides the customer from the seller's view for good: every line of THIS seller in THIS enquiry, all
   * of them closed. Nothing is deleted and staff keep seeing the customer. There is no way back.
   */
  async removeCustomer(actor: ListingActor, scope: SellerScope, lineId: string): Promise<{ lineId: string; lineIds: string[]; removedAt: string }> {
    requireStaffScope(scope, "remove a customer's details");
    const { line, seller } = await this.loadEnquiryLine(scope, lineId);
    const readLines = async () => {
      const { data, error } = await getSupabaseClient()
        .from('web_intake_items')
        .select('id, line_status, seller_notified_at, customer_removed_at')
        .eq('intake_id', line.intake_id)
        .eq('seller_id', line.seller_id as string)
        .eq('item_type', 'PRODUCT')
        .in('line_status', ENQUIRY_LINE_STATUSES);
      if (error) dbFail('load the enquiry lines', error);
      return (data ?? []) as Array<{ id: string; line_status: string; seller_notified_at: string | null; customer_removed_at: string | null }>;
    };
    let lines = await readLines();
    const handed = lines.find((l) => l.seller_notified_at);
    if (seller.is_first_party || !handed) throw new ConflictError('This enquiry was not passed to a seller.');
    if (lines.some((l) => !CLOSED_LINE_STATUSES.includes(l.line_status))) {
      throw new ConflictError("Close this seller's other lines of this enquiry first.");
    }
    const earlier = lines.map((l) => l.customer_removed_at).filter((v): v is string => v != null).sort()[0];
    if (lines.some((l) => l.customer_removed_at == null)) {
      const now = new Date().toISOString();
      // One statement for all the lines; a line another call stamped first keeps its time.
      const { data: stamped, error } = await getSupabaseClient()
        .from('web_intake_items')
        .update({ customer_removed_at: earlier ?? now, customer_removed_by: profileOf(actor), updated_at: now })
        .eq('intake_id', line.intake_id)
        .eq('seller_id', line.seller_id as string)
        .eq('item_type', 'PRODUCT')
        .in('line_status', CLOSED_LINE_STATUSES)
        .is('customer_removed_at', null)
        .select('id');
      if (error) dbFail("remove the customer's details", error);
      const lineCount = ((stamped ?? []) as unknown[]).length;
      // One row per removal, straight after the write so a later failure does not lose it.
      if (earlier === undefined && lineCount > 0) {
        await logActivity({
          ...activityActor(actor, { seller_id: line.seller_id, seller_notified_at: handed.seller_notified_at }),
          action: 'ESS_ENQUIRY_CUSTOMER_REMOVED',
          entityType: 'WEB_INTAKE',
          entityId: line.intake_id,
          details: { lineId: line.id, lineCount },
        });
      }
      lines = await readLines();
      // Never a success while one of the lines still shows the customer.
      if (lines.some((l) => l.customer_removed_at == null)) throw new ConflictError(ENQUIRY_CHANGED);
    }
    const removedAt = lines.map((l) => l.customer_removed_at as string).sort()[0];
    return { lineId: line.id, lineIds: lines.map((l) => l.id), removedAt };
  }

  /**
   * The copy text for the seller of this line: the customer's contact details, the message and ONLY that seller's open
   * lines of this enquiry (handover.ts decides every field).
   */
  async getHandoverText(_actor: ListingActor, scope: SellerScope, lineId: string): Promise<{ text: string; sellerNotifiedAt: string | null; lineIds: string[] }> {
    const { line, intake, seller } = await this.loadEnquiryLine(scope, lineId);
    const rule = canHandover(line, seller);
    if (!rule.ok) throw new ConflictError(rule.message);
    const { data, error } = await getSupabaseClient()
      .from('web_intake_items')
      .select('id, line_no, item_name, quantity, notes, line_status')
      .eq('intake_id', line.intake_id)
      .eq('seller_id', line.seller_id as string)
      .eq('item_type', 'PRODUCT')
      .in('line_status', [...OPEN_LINE_STATUSES])
      .order('line_no', { ascending: true });
    if (error) dbFail('load the enquiry lines', error);
    const lines = ((data ?? []) as Array<{ id: string; item_name: string; quantity: number; notes: string | null }>);
    const customer = handoverCustomer(intake);
    const text = buildHandoverText(
      { ...customer, intakeNumber: intake.intake_number, email: customer.email ?? null },
      lines.map((l) => ({ productName: l.item_name, quantity: l.quantity, note: l.notes ?? null })),
      { name: seller.trade_name || seller.legal_name },
      handoverIncludesEmail(intake.privacy_notice_version),
    );
    return { text, sellerNotifiedAt: line.seller_notified_at ?? null, lineIds: lines.map((l) => l.id) };
  }

  /**
   * A chase note on an open line ("keeps it open with a note"). Allowed for a suspended seller too. The text is stored
   * on the line; the activity log only records that a note was written.
   */
  async setEnquiryNote(actor: ListingActor, scope: SellerScope, lineId: string, note: string): Promise<{ lineId: string }> {
    const { line } = await this.loadEnquiryLine(scope, lineId);
    if (!canTransition(line.line_status, 'QUOTED')) throw new ConflictError('This enquiry is not approved yet or is already closed.');
    const { data, error } = await getSupabaseClient()
      .from('web_intake_items')
      .update({ close_note: note, updated_at: new Date().toISOString() })
      .eq('id', line.id)
      .eq('line_status', line.line_status)
      .select('id');
    if (error) dbFail('save the note', error);
    if (!data || data.length === 0) throw new ConflictError(ENQUIRY_CHANGED);
    await logActivity({
      ...activityActor(actor, line),
      action: 'ESS_ENQUIRY_NOTED',
      entityType: 'WEB_INTAKE',
      entityId: line.intake_id,
      details: { lineId: line.id },
    });
    return { lineId: line.id };
  }

  /** Open lines in the scope past their deadline, for the overview. A flag only, nothing is changed. */
  async enquiryDueCounts(scope: SellerScope): Promise<{ overdue: number; escalate: number }> {
    let q: any = getSupabaseClient()
      .from('web_intake_items')
      .select('id, seller_id, line_status, seller_notified_at, created_at, intake:web_intakes!inner(status, reviewed_at)')
      .eq('item_type', 'PRODUCT')
      .eq('intake.status', 'APPROVED')
      .eq('line_status', 'QUOTE_PENDING');
    q = applySellerFilter<any>(q, resolveSellerFilter(scope));
    if (q === null) return { overdue: 0, escalate: 0 };
    const { data, error } = await q.limit(1000);
    if (error) dbFail('count AC enquiries', error);
    const rows = ((data ?? []) as any[])
      .map((r) => ({ r, intake: Array.isArray(r.intake) ? r.intake[0] : r.intake }))
      .filter(({ intake }) => intake && intake.status === 'APPROVED');
    const sellers = await this.sellersById(rows.map(({ r }) => r.seller_id));
    const nowIso = new Date().toISOString();
    let overdue = 0;
    let escalate = 0;
    for (const { r, intake } of rows) {
      const seller = sellers.get(r.seller_id);
      if (!seller) continue;
      const due = dueState(
        { approvedAt: intake.reviewed_at ?? r.created_at ?? intake.created_at, sellerNotifiedAt: r.seller_notified_at ?? null, status: r.line_status, isFirstParty: seller.is_first_party },
        nowIso,
      );
      if (due.flag === 'OVERDUE') overdue += 1;
      else if (due.flag === 'ESCALATE') escalate += 1;
    }
    return { overdue, escalate };
  }
}

export const enquiriesService = new EnquiriesService();
