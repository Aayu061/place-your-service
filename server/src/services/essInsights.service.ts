import { getSupabaseClient } from '../lib/supabase.js';
import { istDay, lastIstDays, readAll } from './marketplace/istDays.js';
import { dueState } from './marketplace/workingDays.js';

/**
 * The numbers of the ESS admin Overview. Read only. No customer column is selected, and `details` of the activity log
 * never leaves this file. A failed read is an error, never a zero.
 */

const DAYS = 30;
const WEEK = 7;
const TOP_PRODUCTS = 4;
const ACTIVITY_ITEMS = 6;

export interface KindCounts {
  service: number;
  newAc: number;
  amc: number;
  message: number;
}

export interface AdminInsights {
  days: string[];
  requests: { service: number[]; newAc: number[] };
  kinds: { week: KindCounts; month: KindCounts };
  week: { now: number; before: number };
  needPrice: { total: number; late: number };
  steps: { asked: number; sentToSeller: number; priced: number; sold: number };
  topProducts: { id: string; name: string; photoUrl: string | null; count: number }[];
  activity: { id: string; at: string; action: string; subject: string | null }[];
}

interface LineRow {
  item_type: string;
  line_status: string;
  quoted_at: string | null;
  seller_notified_at: string | null;
  product_id: string | null;
  item_name: string;
}
interface IntakeRow {
  id: string;
  kind: string;
  status: string;
  created_at: string;
  items: LineRow[] | null;
}

type SubjectKind = 'product' | 'enquiry' | 'seller' | null;

/** The activity shown, and what its subject is. An action not listed is never selected. Sign-in roles are left out. */
const ACTIVITY: Record<string, SubjectKind> = {
  ESS_LISTING_DRAFTED: 'product',
  ESS_LISTING_SUBMITTED: 'product',
  ESS_LISTING_WITHDRAWN: 'product',
  ESS_LISTING_APPROVED: 'product',
  ESS_LISTING_REJECTED: 'product',
  ESS_LISTING_CLOSED: 'product',
  ESS_PRODUCT_STOCK_SET: 'product',
  ESS_PRODUCT_TAKEN_DOWN: 'product',
  ESS_PRODUCT_PUT_BACK: 'product',
  ESS_PRODUCT_DISPLAY_ORDER_SET: 'product',
  ESS_ENQUIRY_HANDED_OVER: 'enquiry',
  ESS_ENQUIRY_QUOTED: 'enquiry',
  ESS_ENQUIRY_REQUOTED: 'enquiry',
  ESS_ENQUIRY_CLOSED: 'enquiry',
  ESS_ENQUIRY_NOTED: 'enquiry',
  ESS_ENQUIRY_CUSTOMER_REMOVED: 'enquiry',
  ESS_SELLER_CREATED: 'seller',
  ESS_SELLER_UPDATED: 'seller',
  ESS_SELLER_VERIFIED: 'seller',
  ESS_SELLER_STATUS_CHANGED: 'seller',
  ESS_PRODUCT_PHOTO_DELETED: null,
  ESS_CONTENT_PUBLISHED: null,
  ESS_CATALOG_DISPLAY_UPDATED: null,
  ESS_PRICE_UPDATED: null,
  ESS_SERVICE_AREA_SAVED: null,
  ESS_SERVICE_AREA_REMOVED: null,
};

interface LogRow {
  id: string;
  action: string;
  entity_id: string | null;
  details: unknown;
  created_at: string;
}

const one = <T>(v: T | T[] | null | undefined): T | undefined => (Array.isArray(v) ? v[0] : v ?? undefined);
const unique = (values: Array<string | null>) => [...new Set(values.filter((v): v is string => typeof v === 'string' && v !== ''))];
const productIdOf = (row: LogRow): string | null => {
  const id = (row.details as { productId?: unknown } | null)?.productId;
  return typeof id === 'string' && id !== '' ? id : null;
};

function check<T>(what: string, result: { data: T | null; error: { message?: string } | null }): T {
  if (result.error) throw new Error(`Failed to load ${what}: ${result.error.message}`);
  return (result.data ?? []) as T;
}

/** The kinds a request counts in; a basket counts once in each kind it holds. */
function kindsOf(intake: IntakeRow): Array<keyof KindCounts> {
  const has = (type: string) => intake.kind === 'BASKET' && (intake.items ?? []).some((i) => i.item_type === type);
  const kinds: Array<keyof KindCounts> = [];
  if (intake.kind === 'SERVICE_BOOKING' || has('SERVICE')) kinds.push('service');
  if (intake.kind === 'PRODUCT_ENQUIRY' || has('PRODUCT')) kinds.push('newAc');
  if (intake.kind === 'AMC_REQUEST' || intake.kind === 'AMC_RENEWAL' || has('AMC')) kinds.push('amc');
  if (intake.kind === 'CONTACT' || intake.kind === 'SELLER_INTEREST') kinds.push('message');
  return kinds;
}

class EssInsightsService {
  async adminInsights(): Promise<AdminInsights> {
    const nowIso = new Date().toISOString();
    const days = lastIstDays(DAYS, nowIso);
    const [intakes, needPrice, activity] = await Promise.all([this.intakesFrom(days[0]), this.needPrice(nowIso), this.activity()]);

    const none = (): KindCounts => ({ service: 0, newAc: 0, amc: 0, message: 0 });
    const requests = { service: days.map(() => 0), newAc: days.map(() => 0) };
    const kinds = { week: none(), month: none() };
    const week = { now: 0, before: 0 };
    const steps = { asked: 0, sentToSeller: 0, priced: 0, sold: 0 };
    const asked = new Map<string, { productId: string | null; name: string; count: number }>();
    const dayIndex = new Map(days.map((day, i) => [day, i]));

    for (const intake of intakes) {
      const index = dayIndex.get(istDay(intake.created_at));
      if (index === undefined) continue;
      const found = kindsOf(intake);
      const age = DAYS - 1 - index;
      for (const kind of found) {
        kinds.month[kind] += 1;
        if (age < WEEK) kinds.week[kind] += 1;
        if (kind === 'service' || kind === 'newAc') requests[kind][index] += 1;
      }
      if (found.length > 0) {
        if (age < WEEK) week.now += 1;
        else if (age < 2 * WEEK) week.before += 1;
      }
      for (const line of intake.items ?? []) {
        if (line.item_type !== 'PRODUCT') continue;
        // Each later step counts in the earlier ones too: ESS's own ACs are never sent to a seller.
        const sold = line.line_status === 'FULFILLED';
        const priced = sold || line.quoted_at != null;
        steps.asked += 1;
        if (priced || line.seller_notified_at != null) steps.sentToSeller += 1;
        if (priced) steps.priced += 1;
        if (sold) steps.sold += 1;
        // A deleted product leaves only the name kept on the line.
        const key = line.product_id ?? line.item_name;
        const entry = asked.get(key) ?? { productId: line.product_id, name: line.item_name, count: 0 };
        entry.count += 1;
        asked.set(key, entry);
      }
    }

    return { days, requests, kinds, week, needPrice, steps, topProducts: await this.topProducts(asked), activity };
  }

  /** The requests since the start of the India day `firstDay`, with their lines. */
  private intakesFrom(firstDay: string): Promise<IntakeRow[]> {
    const since = new Date(`${firstDay}T00:00:00+05:30`).toISOString();
    return readAll<IntakeRow>(
      (from, to) =>
        getSupabaseClient()
          .from('web_intakes')
          .select('id, kind, status, created_at, items:web_intake_items(item_type, line_status, quoted_at, seller_notified_at, product_id, item_name)')
          .neq('status', 'SPAM')
          .neq('status', 'IMPORTED_ARCHIVE')
          .gte('created_at', since)
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to) as any,
    );
  }

  /** ESS's own AC lines waiting for a price, of any age: an old one is the most late of all. */
  private async needPrice(nowIso: string): Promise<AdminInsights['needPrice']> {
    const lines = await readAll<any>((from, to) =>
      getSupabaseClient()
        .from('web_intake_items')
        .select('id, created_at, intake:web_intakes!inner(status, reviewed_at, created_at), seller:sellers!inner(is_first_party)')
        .eq('item_type', 'PRODUCT')
        .eq('line_status', 'QUOTE_PENDING')
        .eq('intake.status', 'APPROVED')
        .eq('seller.is_first_party', true)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    );
    let late = 0;
    for (const line of lines) {
      const intake = one<any>(line.intake);
      const approvedAt: string = intake?.reviewed_at ?? line.created_at ?? intake?.created_at;
      const { flag } = dueState({ approvedAt, sellerNotifiedAt: null, status: 'QUOTE_PENDING', isFirstParty: true }, nowIso);
      if (flag === 'OVERDUE') late += 1;
    }
    return { total: lines.length, late };
  }

  /** The most asked ACs: the live product's name and photo, also when it is taken down. */
  private async topProducts(asked: Map<string, { productId: string | null; name: string; count: number }>): Promise<AdminInsights['topProducts']> {
    const top = [...asked.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, TOP_PRODUCTS);
    const ids = unique(top.map((t) => t.productId));
    const products = ids.length
      ? check<Array<{ id: string; name: string | null; image_url: string | null }>>(
          'the products',
          await getSupabaseClient().from('ess_products').select('id, name, image_url').in('id', ids),
        )
      : [];
    const byId = new Map(products.map((p) => [p.id, p]));
    return top.map((t) => {
      const product = byId.get(t.productId ?? '');
      return { id: t.productId ?? t.name, name: product?.name || t.name, photoUrl: product?.image_url ?? null, count: t.count };
    });
  }

  private async activity(): Promise<AdminInsights['activity']> {
    const rows = check<LogRow[]>(
      'the activity',
      await getSupabaseClient()
        .from('activity_logs')
        .select('id, action, entity_id, details, created_at')
        .in('action', Object.keys(ACTIVITY))
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(ACTIVITY_ITEMS),
    );
    const idsOf = (kind: SubjectKind, id: (r: LogRow) => string | null) => unique(rows.filter((r) => ACTIVITY[r.action] === kind).map(id));
    const names: Record<'product' | 'enquiry' | 'seller', Map<string, string>> = {
      product: await this.productNames(idsOf('product', productIdOf)),
      enquiry: await this.enquiryNumbers(idsOf('enquiry', (r) => r.entity_id)),
      seller: await this.sellerNames(idsOf('seller', (r) => r.entity_id)),
    };
    return rows.map((r) => {
      const kind = ACTIVITY[r.action];
      const key = kind === 'product' ? productIdOf(r) : r.entity_id;
      return { id: r.id, at: r.created_at, action: r.action, subject: (kind && names[kind].get(key ?? '')) || null };
    });
  }

  /** The live product's name; for one that is gone or not live yet, the newest name in its revisions. */
  private async productNames(ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (ids.length === 0) return out;
    const supabase = getSupabaseClient();
    const live = check<Array<{ id: string; name: string | null }>>('the products', await supabase.from('ess_products').select('id, name').in('id', ids));
    for (const p of live) if (p.name) out.set(p.id, p.name);
    const missing = ids.filter((id) => !out.has(id));
    if (missing.length === 0) return out;
    const revisions = check<Array<{ product_id: string; payload: { name?: unknown } | null }>>(
      'the listing drafts',
      await supabase.from('ess_product_revisions').select('product_id, payload').in('product_id', missing).order('created_at', { ascending: false }),
    );
    for (const r of revisions) {
      const name = r.payload?.name;
      if (!out.has(r.product_id) && typeof name === 'string' && name !== '') out.set(r.product_id, name);
    }
    return out;
  }

  private async enquiryNumbers(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = check<Array<{ id: string; intake_number: string }>>(
      'the enquiry numbers',
      await getSupabaseClient().from('web_intakes').select('id, intake_number').in('id', ids),
    );
    return new Map(rows.map((r) => [r.id, r.intake_number]));
  }

  private async sellerNames(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = check<Array<{ id: string; legal_name: string; trade_name: string | null }>>(
      'the sellers',
      await getSupabaseClient().from('sellers').select('id, legal_name, trade_name').in('id', ids),
    );
    return new Map(rows.map((s) => [s.id, s.trade_name || s.legal_name]));
  }
}

export const essInsightsService = new EssInsightsService();
