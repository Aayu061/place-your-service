import { getSupabaseClient } from '../../lib/supabase.js';
import type { SellerActor } from '../../middleware/sellerActor.js';
import { NotFoundError } from '../../utils/errors.js';
import { logger } from '../../utils/logger.js';
import { applySellerFilter, resolveSellerFilter, type SellerScope } from './scope.js';
import { isSellerPortalEnabled } from './sellerPortal.js';
import { dueState } from './workingDays.js';

/**
 * S14 R2.4: a seller's messages. Database triggers write them (migration 20261220000000); only "price is late" comes from
 * the server tick here, because no row changes at that moment. A message holds kind, subject and note; the website owns
 * the sentences. source_key and entity_id can hold the enquiry's database id, so neither leaves this file, except the
 * entity_id of a listing message (the revision). The seller id comes only from the session.
 */

export const NOTIFICATION_PAGE_SIZE = 20;

export type SellerMessageKind =
  | 'LISTING_APPROVED'
  | 'LISTING_REJECTED'
  | 'ENQUIRY_ASSIGNED'
  | 'ENQUIRY_OVERDUE'
  | 'SELLER_SUSPENDED'
  | 'SELLER_REACTIVATED'
  | 'CHANGE_REQUEST_DECIDED';

export interface SellerMessage {
  id: string;
  kind: SellerMessageKind;
  subject: string | null;
  note: string | null;
  /** Listing messages only. */
  revisionId: string | null;
  at: string;
  read: boolean;
}

/** A late price is announced only for lines handed over this recently. */
const LATE_WINDOW_MS = 14 * 86_400_000;
/** PostgREST returns at most 1000 rows. */
const LATE_PAGE_SIZE = 1000;
const LATE_COLUMNS =
  'id, intake_id, seller_id, line_status, seller_notified_at, intake:web_intakes!inner(status, intake_number), seller:sellers!inner(status, is_first_party)';

interface LateLine {
  intakeId: string;
  sellerId: string;
  intakeNumber: string;
}

const TABLE = 'seller_notifications';

function fail(action: string, error: { code?: string; message?: string }): never {
  throw Object.assign(new Error(`Failed to ${action}: ${error.message ?? 'unknown error'}`), { code: error.code });
}

/** The database's error code, the one part of an error that may be logged. */
const errorCode = (error: unknown): { code?: string } => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? { code } : {};
};

/**
 * Lines still waiting for a price, handed over since `since`, of approved enquiries and ACTIVE outside sellers; only
 * those past the price deadline are returned. `only` narrows it to one enquiry and seller.
 */
async function readLateLines(now: Date, from: number, only?: LateLine): Promise<{ read: number; late: LateLine[] }> {
  let q: any = getSupabaseClient()
    .from('web_intake_items')
    .select(LATE_COLUMNS)
    .eq('item_type', 'PRODUCT')
    .eq('line_status', 'QUOTE_PENDING')
    .gte('seller_notified_at', new Date(now.getTime() - LATE_WINDOW_MS).toISOString())
    .eq('intake.status', 'APPROVED')
    .eq('seller.status', 'ACTIVE')
    .eq('seller.is_first_party', false);
  if (only) q = q.eq('intake_id', only.intakeId).eq('seller_id', only.sellerId);
  const { data, error } = await q.order('id', { ascending: true }).range(from, from + LATE_PAGE_SIZE - 1);
  if (error) fail('load the late enquiry lines', error);
  const rows = (data ?? []) as any[];
  const late: LateLine[] = [];
  for (const r of rows) {
    const intake = Array.isArray(r.intake) ? r.intake[0] : r.intake;
    const { flag } = dueState(
      // approvedAt only matters before the hand-over, and every line here was handed over
      { approvedAt: r.seller_notified_at, sellerNotifiedAt: r.seller_notified_at, status: r.line_status, isFirstParty: false },
      now.toISOString(),
    );
    if (flag === 'OVERDUE' || flag === 'ESCALATE') late.push({ intakeId: r.intake_id, sellerId: r.seller_id, intakeNumber: intake.intake_number });
  }
  return { read: rows.length, late };
}

class SellerNotificationsService {
  /** Newest first, NOTIFICATION_PAGE_SIZE a page (page 1 = newest). */
  async listMessages(scope: SellerScope, page: number): Promise<{ messages: SellerMessage[]; page: number; hasMore: boolean }> {
    let q: any = getSupabaseClient().from(TABLE).select('id, kind, subject, note, entity_id, created_at, read_at');
    q = applySellerFilter<any>(q, resolveSellerFilter(scope));
    if (q === null) return { messages: [], page, hasMore: false };
    const from = (page - 1) * NOTIFICATION_PAGE_SIZE;
    // One row more than a page holds, to know whether there is a next one; id breaks created_at ties.
    const { data, error } = await q
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + NOTIFICATION_PAGE_SIZE);
    if (error) fail('load your messages', error);
    const rows = (data ?? []) as any[];
    const messages = rows.slice(0, NOTIFICATION_PAGE_SIZE).map((r): SellerMessage => ({
      id: r.id,
      kind: r.kind,
      subject: r.subject ?? null,
      note: r.note ?? null,
      revisionId: String(r.kind).startsWith('LISTING_') ? r.entity_id ?? null : null,
      at: r.created_at,
      read: r.read_at != null,
    }));
    return { messages, page, hasMore: rows.length > NOTIFICATION_PAGE_SIZE };
  }

  async unreadCount(scope: SellerScope): Promise<number> {
    let q: any = getSupabaseClient().from(TABLE).select('id', { count: 'exact', head: true }).is('read_at', null);
    q = applySellerFilter<any>(q, resolveSellerFilter(scope));
    if (q === null) return 0;
    const { count, error } = await q;
    if (error) fail('count your messages', error);
    return count ?? 0;
  }

  /** A message already read keeps its first reader. Another seller's id is 404, like an unknown one. */
  async markRead(actor: SellerActor, id: string): Promise<{ id: string }> {
    if ((await this.applyRead(actor, [id])) > 0) return { id };
    const { data, error } = await getSupabaseClient().from(TABLE).select('id').eq('id', id).eq('seller_id', actor.sellerId).maybeSingle();
    if (error) fail('load the message', error);
    if (!data) throw new NotFoundError('Message not found');
    return { id };
  }

  /**
   * Exactly the messages sent (those on the page), never "all up to a time": a message that commits late can carry an
   * earlier time. Another seller's id matches nothing.
   */
  async markManyRead(actor: SellerActor, ids: string[]): Promise<{ marked: number }> {
    return { marked: await this.applyRead(actor, ids) };
  }

  /**
   * Writes one ENQUIRY_OVERDUE message per enquiry and seller once a price is late; returns how many were new. Safe to
   * run again or twice at once: source_key is unique and a conflict is ignored. Never throws; logs ids and error codes only.
   */
  async notifyLatePrices(now: Date = new Date()): Promise<number> {
    if (!isSellerPortalEnabled()) return 0;
    let written = 0;
    try {
      const groups = new Map<string, LateLine>();
      for (let from = 0; ; from += LATE_PAGE_SIZE) {
        const { read, late } = await readLateLines(now, from);
        for (const line of late) groups.set(`overdue:${line.intakeId}:${line.sellerId}`, line);
        if (read < LATE_PAGE_SIZE) break;
      }
      for (const [key, line] of groups) {
        try {
          // checked again just before the insert: it may have been priced or closed meanwhile
          if ((await readLateLines(now, 0, line)).late.length === 0) continue;
          const { data, error } = await getSupabaseClient()
            .from(TABLE)
            .upsert(
              {
                seller_id: line.sellerId,
                kind: 'ENQUIRY_OVERDUE',
                entity_id: line.intakeId,
                subject: line.intakeNumber.slice(0, 200),
                source_key: key,
              },
              { onConflict: 'source_key', ignoreDuplicates: true },
            )
            .select('id');
          if (error) fail('write the message', error);
          written += (data ?? []).length;
        } catch (error) {
          logger.warn('Late price message was not written', { intakeId: line.intakeId, sellerId: line.sellerId, ...errorCode(error) });
        }
      }
    } catch (error) {
      logger.warn('Late price check failed', errorCode(error));
    }
    return written;
  }

  /** Marks the unread ones among these ids of this seller; returns how many. */
  private async applyRead(actor: SellerActor, ids: string[]): Promise<number> {
    const { data, error } = await getSupabaseClient()
      .from(TABLE)
      .update({ read_at: new Date().toISOString(), read_by: actor.profileId })
      .eq('seller_id', actor.sellerId)
      .in('id', ids)
      .is('read_at', null)
      .select('id');
    if (error) fail('mark the message as read', error);
    return (data ?? []).length;
  }
}

export const sellerNotificationsService = new SellerNotificationsService();
