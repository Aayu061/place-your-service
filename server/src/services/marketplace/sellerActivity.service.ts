import { getSupabaseClient } from '../../lib/supabase.js';
import type { SellerActor } from '../../middleware/sellerActor.js';
import { SELLER_FIELD_NAMES } from './sellers.service.js';

/**
 * S14 R2.4: what was done on a seller's account, read from activity_logs.
 *
 * SELLER_ACTIVITY is the whitelist: an action not in it is never selected, and `details` never leaves this file. Each entry
 * picks the one value the seller may see and checks its type, so an unexpected value becomes null. Staff are "ESS" with no
 * name. The seller id comes only from the session, also for every look-up of an enquiry number or a product name.
 */

export const ACTIVITY_PAGE_SIZE = 20;

interface LogRow {
  id: string;
  action: string;
  actor_profile_id: string | null;
  actor_kind: string | null;
  entity_id: string | null;
  details: unknown;
  created_at: string;
}

/** The names looked up for the page: intake id to enquiry number, product id to product name. */
interface Names {
  enquiries: Map<string, string>;
  products: Map<string, string>;
}

type Entry = (row: LogRow, names: Names) => { subject: string | null; detail: string | null };

const detailsOf = (row: LogRow): Record<string, unknown> =>
  typeof row.details === 'object' && row.details !== null ? (row.details as Record<string, unknown>) : {};

const productIdOf = (row: LogRow): string | null => {
  const id = detailsOf(row).productId;
  return typeof id === 'string' && id !== '' ? id : null;
};

const oneOf = (value: unknown, allowed: readonly string[]) => (typeof value === 'string' && allowed.includes(value) ? value : null);
const numberText = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : null);

const product = (row: LogRow, names: Names) => names.products.get(productIdOf(row) ?? '') ?? null;
const enquiry = (row: LogRow, names: Names) => names.enquiries.get(row.entity_id ?? '') ?? null;

const listing: Entry = (row, names) => ({ subject: product(row, names), detail: null });
const stock: Entry = (row, names) => ({ subject: product(row, names), detail: numberText(detailsOf(row).stock) });
const enquiryOnly: Entry = (row, names) => ({ subject: enquiry(row, names), detail: null });
const quote: Entry = (row, names) => ({ subject: enquiry(row, names), detail: numberText(detailsOf(row).total) });
/** The result only, never the reason. */
const closed: Entry = (row, names) => ({ subject: enquiry(row, names), detail: oneOf(detailsOf(row).result, ['SOLD', 'NOT_TAKEN']) });
/** The new status only, never the reason. */
const status: Entry = (row) => ({ subject: null, detail: oneOf(detailsOf(row).to, ['PENDING_REVIEW', 'ACTIVE', 'SUSPENDED', 'REJECTED']) });
/** Which fields, never their values. */
const fields: Entry = (row) => {
  const list = detailsOf(row).fields;
  const known = Array.isArray(list) ? list.filter((f): f is string => oneOf(f, SELLER_FIELD_NAMES) !== null) : [];
  return { subject: null, detail: known.length > 0 ? known.join(', ') : null };
};
const plain: Entry = () => ({ subject: null, detail: null });

const SELLER_ACTIVITY = {
  ESS_LISTING_DRAFTED: listing,
  ESS_LISTING_SUBMITTED: listing,
  ESS_LISTING_WITHDRAWN: listing,
  ESS_LISTING_APPROVED: listing,
  ESS_LISTING_REJECTED: listing,
  ESS_LISTING_CLOSED: listing,
  ESS_PRODUCT_STOCK_SET: stock,
  ESS_PRODUCT_TAKEN_DOWN: listing,
  ESS_PRODUCT_PUT_BACK: listing,
  ESS_ENQUIRY_HANDED_OVER: enquiryOnly,
  ESS_ENQUIRY_QUOTED: quote,
  ESS_ENQUIRY_REQUOTED: quote,
  ESS_ENQUIRY_CLOSED: closed,
  ESS_ENQUIRY_CUSTOMER_REMOVED: enquiryOnly,
  ESS_SELLER_STATUS_CHANGED: status,
  ESS_SELLER_UPDATED: fields,
  SELLER_CHANGE_REQUESTED: fields,
  SELLER_CHANGE_REJECTED: fields,
  SELLER_USER_INVITED: plain,
  SELLER_ACCESS_REISSUED: plain,
  SELLER_USER_REVOKED: plain,
  SELLER_PASSWORD_SET: plain,
} satisfies Record<string, Entry>;

export type SellerActivityAction = keyof typeof SELLER_ACTIVITY;

export interface SellerActivityItem {
  id: string;
  at: string;
  who: 'ESS' | 'YOU' | 'COLLEAGUE';
  /** A colleague's name; null for ESS and for your own rows. */
  name: string | null;
  action: SellerActivityAction;
  subject: string | null;
  detail: string | null;
}

const unique = (values: Array<string | null>) => [...new Set(values.filter((v): v is string => typeof v === 'string' && v !== ''))];

function fail(error: { message?: string }): never {
  throw new Error(`Failed to load the activity: ${error.message ?? 'unknown error'}`);
}

class SellerActivityService {
  /** The seller's own rows, newest first, ACTIVITY_PAGE_SIZE a page (page 1 = newest). */
  async listSellerActivity(actor: SellerActor, page: number): Promise<{ items: SellerActivityItem[]; page: number; hasMore: boolean }> {
    const from = (page - 1) * ACTIVITY_PAGE_SIZE;
    // One row more than a page holds, to know whether there is a next one; id breaks created_at ties.
    const { data, error } = await getSupabaseClient()
      .from('activity_logs')
      .select('id, action, actor_profile_id, actor_kind, entity_id, details, created_at')
      .eq('seller_id', actor.sellerId)
      .in('action', Object.keys(SELLER_ACTIVITY))
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + ACTIVITY_PAGE_SIZE);
    if (error) fail(error);
    const found = (data ?? []) as LogRow[];
    const rows = found.slice(0, ACTIVITY_PAGE_SIZE);
    const colleague = (r: LogRow) => r.actor_kind === 'SELLER' && r.actor_profile_id !== actor.profileId;
    const [enquiries, products, people] = await Promise.all([
      this.enquiryNumbers(actor.sellerId, unique(rows.map((r) => (r.action.startsWith('ESS_ENQUIRY_') ? r.entity_id : null)))),
      this.productNames(actor.sellerId, unique(rows.map(productIdOf))),
      this.personNames(unique(rows.filter(colleague).map((r) => r.actor_profile_id))),
    ]);
    const items = rows.map((r): SellerActivityItem => {
      const action = r.action as SellerActivityAction;
      return {
        id: r.id,
        at: r.created_at,
        who: r.actor_kind !== 'SELLER' ? 'ESS' : colleague(r) ? 'COLLEAGUE' : 'YOU',
        name: colleague(r) ? people.get(r.actor_profile_id ?? '') ?? null : null,
        action,
        ...SELLER_ACTIVITY[action](r, { enquiries, products }),
      };
    });
    return { items, page, hasMore: found.length > ACTIVITY_PAGE_SIZE };
  }

  /** Only enquiries with a line handed over to this seller. */
  private async enquiryNumbers(sellerId: string, intakeIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (intakeIds.length === 0) return out;
    const { data, error } = await getSupabaseClient()
      .from('web_intake_items')
      .select('intake_id, intake:web_intakes!inner(intake_number)')
      .eq('seller_id', sellerId)
      .in('intake_id', intakeIds)
      .not('seller_notified_at', 'is', null);
    if (error) fail(error);
    for (const r of (data ?? []) as any[]) {
      const intake = Array.isArray(r.intake) ? r.intake[0] : r.intake;
      if (intake?.intake_number) out.set(r.intake_id, intake.intake_number);
    }
    return out;
  }

  /** The live product's name; for a product that is gone (or not live yet), the newest name in this seller's revisions. */
  private async productNames(sellerId: string, productIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (productIds.length === 0) return out;
    const supabase = getSupabaseClient();
    const live = await supabase.from('ess_products').select('id, name').eq('seller_id', sellerId).in('id', productIds);
    if (live.error) fail(live.error);
    for (const p of (live.data ?? []) as Array<{ id: string; name: string | null }>) if (p.name) out.set(p.id, p.name);
    const missing = productIds.filter((id) => !out.has(id));
    if (missing.length === 0) return out;
    const revisions = await supabase
      .from('ess_product_revisions')
      .select('product_id, payload')
      .eq('seller_id', sellerId)
      .in('product_id', missing)
      .order('created_at', { ascending: false });
    if (revisions.error) fail(revisions.error);
    for (const r of (revisions.data ?? []) as Array<{ product_id: string; payload: { name?: unknown } | null }>) {
      const name = r.payload?.name;
      if (!out.has(r.product_id) && typeof name === 'string' && name !== '') out.set(r.product_id, name);
    }
    return out;
  }

  private async personNames(profileIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (profileIds.length === 0) return out;
    const { data, error } = await getSupabaseClient().from('profiles').select('id, full_name').in('id', profileIds);
    if (error) fail(error);
    for (const p of (data ?? []) as Array<{ id: string; full_name: string | null }>) if (p.full_name) out.set(p.id, p.full_name);
    return out;
  }
}

export const sellerActivityService = new SellerActivityService();
