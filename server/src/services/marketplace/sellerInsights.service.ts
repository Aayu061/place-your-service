import { getSupabaseClient } from '../../lib/supabase.js';
import { ForbiddenError } from '../../utils/errors.js';
import { ENQUIRY_LINE_STATUSES, enquiriesService } from './enquiries.service.js';
import { istDay, lastIstDays, readAll } from './istDays.js';
import type { SellerScope } from './scope.js';
import { addWorkingDays, PRICE_DUE_DAYS } from './workingDays.js';

/**
 * The numbers of the seller Home. Read only, for one seller. Every read goes through handedOverLines(scope) or carries
 * the scope's seller_id. No customer column is selected, and `details` of the activity log never leaves this file.
 * A failed read is an error, never a zero.
 */

const DAYS = 30;
const TOP_PRODUCTS = 4;

export interface SellerInsights {
  /** The last 30 India days, oldest first. */
  days: string[];
  /** AC enquiry lines on each of those days, by the day ESS sent them. */
  enquiries: number[];
  /** Indian calendar months: this one and the one before. */
  month: { now: number; before: number };
  /** Lines sent in the last 30 days; null when none has been answered or is past its deadline. */
  answered: { onTime: number; total: number } | null;
  topProducts: { id: string; name: string; photoUrl: string | null; count: number }[];
}

interface LineRow {
  id: string;
  line_status: string;
  seller_notified_at: string;
  quoted_at: string | null;
  product_id: string | null;
  item_name: string;
}

interface Asked {
  productId: string | null;
  name: string;
  count: number;
}

/** The India month before the one of `day`, as `2026-11`. */
function monthBefore(day: string): string {
  const [year, month] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
}

class SellerInsightsService {
  async getSellerInsights(scope: SellerScope): Promise<SellerInsights> {
    // Staff scope would be every seller's numbers in one answer.
    if (scope.kind !== 'SELLER') throw new ForbiddenError('Only a seller can see these numbers.');
    const nowIso = new Date().toISOString();
    const days = lastIstDays(DAYS, nowIso);
    const thisMonth = days[DAYS - 1].slice(0, 7);
    const lastMonth = monthBefore(days[DAYS - 1]);
    const startOfDay = (day: string) => new Date(`${day}T00:00:00+05:30`).toISOString();
    // The month before usually starts before day 1; on 1 March it does not reach back far enough.
    const firstDay = [`${lastMonth}-01`, days[0]].sort()[0];
    const [lines, firstLogged] = await Promise.all([
      this.lines(scope, startOfDay(firstDay)),
      this.firstLoggedPrices(scope.sellerId, startOfDay(days[0])),
    ]);

    const enquiries = days.map(() => 0);
    const month = { now: 0, before: 0 };
    const answered = { onTime: 0, total: 0 };
    const asked = new Map<string, Asked>();
    const dayIndex = new Map(days.map((day, i) => [day, i]));

    for (const line of lines) {
      const day = istDay(line.seller_notified_at);
      if (day.startsWith(thisMonth)) month.now += 1;
      else if (day.startsWith(lastMonth)) month.before += 1;

      const index = dayIndex.get(day);
      if (index === undefined) continue;
      enquiries[index] += 1;

      // A deleted product leaves only the name kept on the line.
      const key = line.product_id ?? line.item_name;
      const entry = asked.get(key) ?? { productId: line.product_id, name: line.item_name, count: 0 };
      entry.count += 1;
      asked.set(key, entry);

      // quoted_at moves with a new price, the log keeps the first one. The earlier of the two, because a log row
      // written by a queued-again email can be later than the price itself.
      const priceTimes = [firstLogged.get(line.id), line.quoted_at].filter((v): v is string => !!v).map((v) => Date.parse(v));
      const due = Date.parse(addWorkingDays(line.seller_notified_at, PRICE_DUE_DAYS));
      if (priceTimes.length > 0) {
        answered.total += 1;
        if (Math.min(...priceTimes) < due) answered.onTime += 1;
      } else if (line.line_status === 'QUOTE_PENDING' && Date.parse(nowIso) >= due) {
        answered.total += 1;
      }
    }

    return {
      days,
      enquiries,
      month,
      answered: answered.total > 0 ? answered : null,
      topProducts: await this.topProducts(scope.sellerId, asked),
    };
  }

  /** This seller's lines sent since `since`. */
  private lines(scope: SellerScope, since: string): Promise<LineRow[]> {
    return readAll<LineRow>((from, to) => {
      const q = enquiriesService.handedOverLines(
        scope,
        'id, line_status, seller_notified_at, quoted_at, product_id, item_name, intake:web_intakes!inner(status)',
        ENQUIRY_LINE_STATUSES,
      );
      // null is the filter for "no rows"; a seller scope with no requested id never gives it
      if (q === null) return Promise.resolve({ data: [], error: null });
      return q.gte('seller_notified_at', since).order('seller_notified_at', { ascending: true }).order('id', { ascending: true }).range(from, to);
    });
  }

  /** Line id -> when its oldest "price given" row of this seller was written. */
  private async firstLoggedPrices(sellerId: string, since: string): Promise<Map<string, string>> {
    const rows = await readAll<{ details: unknown; created_at: string }>(
      (from, to) =>
        getSupabaseClient()
          .from('activity_logs')
          .select('details, created_at')
          .eq('seller_id', sellerId)
          // a new price too: the first one has no row when its email could not be queued
          .in('action', ['ESS_ENQUIRY_QUOTED', 'ESS_ENQUIRY_REQUOTED'])
          // a price is never older than the hand-over, so the window of the lines is enough
          .gte('created_at', since)
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to) as any,
    );
    const first = new Map<string, string>();
    for (const row of rows) {
      const lineId = (row.details as { lineId?: unknown } | null)?.lineId;
      if (typeof lineId === 'string' && !first.has(lineId)) first.set(lineId, row.created_at);
    }
    return first;
  }

  /** The most asked ACs: the name and photo of this seller's product, else the name kept on the line. */
  private async topProducts(sellerId: string, asked: Map<string, Asked>): Promise<SellerInsights['topProducts']> {
    const top = [...asked.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, TOP_PRODUCTS);
    const ids = top.map((t) => t.productId).filter((v): v is string => !!v);
    const byId = new Map<string, { name: string | null; image_url: string | null }>();
    if (ids.length > 0) {
      const { data, error } = await getSupabaseClient().from('ess_products').select('id, name, image_url').eq('seller_id', sellerId).in('id', ids);
      if (error) throw new Error(`Failed to load the products: ${error.message}`);
      for (const p of (data ?? []) as Array<{ id: string; name: string | null; image_url: string | null }>) byId.set(p.id, p);
    }
    return top.map((t) => {
      const product = byId.get(t.productId ?? '');
      return { id: t.productId ?? t.name, name: product?.name || t.name, photoUrl: product?.image_url ?? null, count: t.count };
    });
  }
}

export const sellerInsightsService = new SellerInsightsService();
