import { randomBytes } from 'node:crypto';
import { getSupabaseClient } from '../lib/supabase.js';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, PriceChangedError, ValidationError } from '../utils/errors.js';
import { logActivity } from './audit.service.js';
import { hasUnescapableWildcard, likeLiteral } from '../utils/postgrestFilter.js';
import { catalogService, priceBreakup } from './catalog.service.js';
import { mapSeller } from './essSite.service.js';
import { outboxService } from './outbox.service.js';
import type { EssActor, EssRole } from '../middleware/essActor.js';
import { businessIdentitySchema } from '../validators/ess.validator.js';
import { staffScope } from './marketplace/scope.js';
import { enquiriesService } from './marketplace/enquiries.service.js';
import { takenDownBy } from './marketplace/takenDown.js';
import { isSellerUserRefusal, SELLER_USER_NO_ESS_ROLE } from '../utils/roleSeparation.js';

/**
 * ESS admin area (signed /api/v1/ess/admin routes, ESS Admin / ESS Staff session required).
 * Prices of services and AMC plans stay with PYS Admin; ESS only decides what the website shows.
 */

const MAX_CONTENT_BYTES = 64 * 1024;

/** Only ESS Admin may change these blocks (legal and business facts). */
const ADMIN_ONLY_CONTENT = /^(business\.|legal\.)/;

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'ac'
  );
}

function mapAdminProduct(row: any) {
  const seller = Array.isArray(row.seller) ? row.seller[0] : row.seller;
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    brand: row.brand ?? null,
    modelNumber: row.model_number ?? null,
    tonnage: row.tonnage ?? null,
    starRating: row.star_rating ?? null,
    price: row.price === null || row.price === undefined ? null : Number(row.price),
    mrp: row.mrp === null || row.mrp === undefined ? null : Number(row.mrp),
    stock: Number(row.stock ?? 0),
    inStock: Boolean(row.in_stock),
    isCustomQuote: Boolean(row.is_custom_quote),
    description: row.description ?? null,
    coolingCapacity: row.cooling_capacity ?? null,
    powerConsumption: row.power_consumption ?? null,
    refrigerant: row.refrigerant ?? null,
    noiseLevel: row.noise_level ?? null,
    dimensions: row.dimensions ?? null,
    warranty: row.warranty ?? null,
    keyFeatures: row.key_features ?? [],
    imageUrl: row.image_url ?? null,
    spaceType: row.space_type ?? null,
    idealFor: row.ideal_for ?? null,
    countryOfOrigin: row.country_of_origin ?? null,
    manufacturerName: row.manufacturer_name ?? null,
    manufacturerAddress: row.manufacturer_address ?? null,
    consumerCare: row.consumer_care ?? null,
    isPublished: row.is_published !== false,
    takenDownBy: takenDownBy(row),
    displayOrder: Number(row.display_order ?? 100),
    seller: seller ? mapSeller(seller) : null,
    updatedAt: row.updated_at ?? null,
  };
}
export type EssAdminProduct = ReturnType<typeof mapAdminProduct>;

const ADMIN_PRODUCT_SELECT =
  '*, seller:sellers!ess_products_seller_id_fkey(seller_code, legal_name, trade_name, gstin, address, phone, email, ' +
  'grievance_officer_name, grievance_officer_email, grievance_officer_phone, return_policy, is_first_party, status)';

const SERVICE_PRICE_COLS = 'code, name, category, pricing_model, base_price, gst_rate_percent, is_public, is_active, updated_at';
const AMC_PRICE_COLS =
  'id, public_code, plan_code, name, category, pricing_model, rate_split_small, rate_split_large, rate_window_small, rate_window_large, rate_flat, gst_rate_percent, is_public, is_active, updated_at';
type AmcRateKey = 'splitSmall' | 'splitLarge' | 'windowSmall' | 'windowLarge' | 'flat';
const AMC_RATE_COLUMNS: Record<AmcRateKey, string> = {
  splitSmall: 'rate_split_small', splitLarge: 'rate_split_large', windowSmall: 'rate_window_small', windowLarge: 'rate_window_large', flat: 'rate_flat',
};
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function mapServicePrice(s: any) {
  const gst = Number(s.gst_rate_percent);
  return {
    code: s.code, name: s.name, category: s.category, pricingModel: s.pricing_model,
    basePrice: numOrNull(s.base_price), gstRatePercent: gst,
    total: s.pricing_model === 'QUOTE_AFTER_DIAGNOSIS' ? null : (priceBreakup(s.base_price, gst)?.total ?? null),
    isPublic: Boolean(s.is_public), isActive: Boolean(s.is_active),
    updatedAt: s.updated_at as string,
  };
}

function mapAmcPrice(p: any) {
  return {
    code: p.public_code ?? p.plan_code, planCode: p.plan_code, name: p.name, category: p.category, pricingModel: p.pricing_model,
    rates: {
      splitSmall: numOrNull(p.rate_split_small), splitLarge: numOrNull(p.rate_split_large),
      windowSmall: numOrNull(p.rate_window_small), windowLarge: numOrNull(p.rate_window_large), flat: numOrNull(p.rate_flat),
    },
    gstRatePercent: Number(p.gst_rate_percent),
    isPublic: Boolean(p.is_public), isActive: Boolean(p.is_active), updatedAt: p.updated_at as string,
  };
}

function dbFail(action: string, error: { code?: string; message?: string }): never {
  if (error.code === '23505') throw new ConflictError(`Could not ${action}: it already exists`);
  if (error.code === '23514' || error.code === '22P02' || error.code === '23502') {
    throw new BadRequestError(`Could not ${action}: some values are not valid`);
  }
  throw new Error(`Failed to ${action}: ${error.message}`);
}

const isAdmin = (actor: EssActor) => actor.roles.includes('ESS_ADMIN');

class EssAdminService {
  me(actor: EssActor) {
    return { profileId: actor.profileId, email: actor.email, name: actor.name, roles: actor.roles, isPysAdmin: actor.isPysAdmin };
  }

  async overview() {
    const supabase = getSupabaseClient();
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const count = async (build: (q: any) => any): Promise<number> => {
      const { count: n, error } = await build(supabase.from('web_intakes').select('id', { count: 'exact', head: true }));
      if (error) throw new Error(`Failed to count requests: ${error.message}`);
      return n ?? 0;
    };
    const [pending, last24h, sellerInterest, products, content, enquiries, changes] = await Promise.all([
      count((q) => q.eq('status', 'PENDING_REVIEW')),
      count((q) => q.gte('created_at', since).neq('status', 'SPAM')),
      count((q) => q.eq('status', 'PENDING_REVIEW').eq('kind', 'SELLER_INTEREST')),
      supabase.from('ess_products').select('id, is_published'),
      supabase.from('site_content_blocks').select('key, draft_body, published_body'),
      enquiriesService.enquiryDueCounts(staffScope()),
      supabase.from('seller_change_requests').select('id', { count: 'exact', head: true }).eq('status', 'PENDING'),
    ]);
    if ((changes as any).error) throw new Error(`Failed to count change requests: ${(changes as any).error.message}`);
    if ((products as any).error) throw new Error(`Failed to count products: ${(products as any).error.message}`);
    if ((content as any).error) throw new Error(`Failed to read content: ${(content as any).error.message}`);
    const productRows = ((products as any).data ?? []) as Array<{ is_published: boolean }>;
    const unpublished = ((content as any).data ?? []).filter(
      (b: any) => JSON.stringify(b.draft_body) !== JSON.stringify(b.published_body)
    ).length;
    return {
      requests: { pendingReview: pending, last24Hours: last24h, sellerInterestPending: sellerInterest },
      products: { total: productRows.length, published: productRows.filter((p) => p.is_published !== false).length },
      content: { blocksWithUnpublishedChanges: unpublished },
      enquiries,
      changeRequests: (changes as any).count ?? 0,
    };
  }

  /* ---------------------------------------------------------------- products */

  async listProducts(): Promise<Array<EssAdminProduct & { pendingRevision: { id: string; status: string } | null }>> {
    const { data, error } = await getSupabaseClient()
      .from('ess_products')
      .select(ADMIN_PRODUCT_SELECT)
      .order('display_order', { ascending: true })
      .order('name', { ascending: true });
    if (error) throw new Error(`Failed to load products: ${error.message}`);
    // the open draft (DRAFT or SUBMITTED) of each product, if any: at most one per product (unique index)
    const { data: open, error: openError } = await getSupabaseClient()
      .from('ess_product_revisions')
      .select('id, product_id, status')
      .in('status', ['DRAFT', 'SUBMITTED']);
    if (openError) throw new Error(`Failed to load listing drafts: ${openError.message}`);
    const pending = new Map(((open ?? []) as Array<{ id: string; product_id: string; status: string }>).map((r) => [r.product_id, { id: r.id, status: r.status }]));
    return (data ?? []).map((row) => ({ ...mapAdminProduct(row), pendingRevision: pending.get((row as any).id) ?? null }));
  }

  /* ---------------------------------------------------------------- content */

  async listContent() {
    const { data, error } = await getSupabaseClient()
      .from('site_content_blocks')
      .select('key, draft_body, published_body, published_version, published_at, draft_updated_at')
      .order('key');
    if (error) throw new Error(`Failed to load content: ${error.message}`);
    return ((data ?? []) as any[]).map((b) => ({
      key: b.key,
      publishedVersion: Number(b.published_version),
      publishedAt: b.published_at ?? null,
      draftUpdatedAt: b.draft_updated_at,
      hasUnpublishedChanges: JSON.stringify(b.draft_body) !== JSON.stringify(b.published_body),
      adminOnly: ADMIN_ONLY_CONTENT.test(b.key),
    }));
  }

  async getContent(key: string) {
    const { data, error } = await getSupabaseClient()
      .from('site_content_blocks')
      .select('key, draft_body, published_body, published_version, published_at, draft_updated_at')
      .eq('key', key)
      .maybeSingle();
    if (error) throw new Error(`Failed to load content: ${error.message}`);
    if (!data) throw new NotFoundError('Content block not found');
    const b = data as any;
    const { data: versions, error: vErr } = await getSupabaseClient()
      .from('site_content_versions')
      .select('version, published_at')
      .eq('key', key)
      .order('version', { ascending: false })
      .limit(20);
    if (vErr) throw new Error(`Failed to load content history: ${vErr.message}`);
    return {
      key: b.key,
      draft: b.draft_body,
      published: b.published_body ?? null,
      publishedVersion: Number(b.published_version),
      publishedAt: b.published_at ?? null,
      draftUpdatedAt: b.draft_updated_at,
      adminOnly: ADMIN_ONLY_CONTENT.test(b.key),
      history: ((versions ?? []) as any[]).map((v) => ({ version: Number(v.version), publishedAt: v.published_at })),
    };
  }

  async saveDraft(key: string, body: Record<string, unknown>, actor: EssActor) {
    if (ADMIN_ONLY_CONTENT.test(key) && !isAdmin(actor)) throw new ForbiddenError('Only an ESS Admin can edit business and legal details.');
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_CONTENT_BYTES) {
      throw new BadRequestError('This content is too long (64 KB limit).');
    }
    if (key === 'business.identity') {
      const parsed = businessIdentitySchema.safeParse(body);
      if (!parsed.success) {
        throw new ValidationError(
          'Request validation failed',
          parsed.error.issues.map((i) => ({ field: `body.${i.path.join('.')}`, message: i.message, code: i.code }))
        );
      }
      body = parsed.data as Record<string, unknown>;
    }
    const { error } = await getSupabaseClient()
      .from('site_content_blocks')
      .upsert(
        { key, draft_body: body, draft_updated_by: actor.profileId, draft_updated_at: new Date().toISOString() },
        { onConflict: 'key' }
      );
    if (error) dbFail('save the draft', error);
    return this.getContent(key);
  }

  async publish(key: string, actor: EssActor) {
    if (!isAdmin(actor)) throw new ForbiddenError('Only an ESS Admin can publish website content.');
    const { data, error } = await getSupabaseClient().rpc('publish_site_content', { p_key: key, p_actor: actor.profileId });
    if (error) {
      if ((error as any).code === 'P0002') throw new NotFoundError('Content block not found');
      throw new Error(`Failed to publish: ${error.message}`);
    }
    await logActivity({
      actorProfileId: actor.profileId,
      action: 'ESS_CONTENT_PUBLISHED',
      entityType: 'SITE_CONTENT',
      entityId: null,
      details: data as Record<string, unknown>,
    });
    return this.getContent(key);
  }

  /* ---------------------------------------------------------------- catalog display */

  async getCatalogDisplay() {
    const supabase = getSupabaseClient();
    const [services, plans] = await Promise.all([
      supabase.from('service_catalog_items').select('code, name, category, is_public, is_active, display_order').order('display_order'),
      supabase.from('amc_plans').select('public_code, plan_code, name, category, is_public, is_active, display_order').order('display_order'),
    ]);
    if (services.error) throw new Error(`Failed to load services: ${services.error.message}`);
    if (plans.error) throw new Error(`Failed to load AMC plans: ${plans.error.message}`);
    return {
      services: ((services.data ?? []) as any[]).map((s) => ({
        code: s.code, name: s.name, category: s.category, isPublic: Boolean(s.is_public), isActive: Boolean(s.is_active),
        displayOrder: Number(s.display_order),
      })),
      amcPlans: ((plans.data ?? []) as any[]).map((p) => ({
        code: p.public_code ?? p.plan_code, planCode: p.plan_code, name: p.name, category: p.category,
        isPublic: Boolean(p.is_public), isActive: Boolean(p.is_active), displayOrder: Number(p.display_order ?? 100),
      })),
    };
  }

  async updateCatalogDisplay(
    items: Array<{ type: 'SERVICE' | 'AMC'; code: string; isPublic?: boolean; displayOrder?: number }>,
    actor: EssActor
  ) {
    // Items with nothing to change are skipped, as before.
    const changes = items
      .filter((it) => it.isPublic !== undefined || it.displayOrder !== undefined)
      .map((it) => ({
        type: it.type,
        code: it.code,
        ...(it.isPublic !== undefined ? { isPublic: it.isPublic } : {}),
        ...(it.displayOrder !== undefined ? { displayOrder: it.displayOrder } : {}),
      }));
    try {
      if (changes.length > 0) {
        // One database transaction: an unknown code or any error undoes the whole save.
        const { error } = await getSupabaseClient().rpc('ess_update_catalog_display', { p_items: changes });
        if (error) {
          if ((error as { code?: string }).code === 'P0002') throw new NotFoundError(error.message);
          dbFail('update what the website shows', error);
        }
      }
    } finally {
      // Success or not, the next public catalogue read re-checks the version (keeps the last good copy).
      catalogService.markStale();
    }
    await logActivity({
      actorProfileId: actor.profileId,
      action: 'ESS_CATALOG_DISPLAY_UPDATED',
      entityType: 'CATALOG',
      entityId: null,
      details: { items },
    });
    return this.getCatalogDisplay();
  }

  /* ---------------------------------------------------------------- prices (PR 10) */

  async getPrices() {
    const supabase = getSupabaseClient();
    const [services, plans] = await Promise.all([
      supabase.from('service_catalog_items').select(SERVICE_PRICE_COLS).order('display_order'),
      supabase.from('amc_plans').select(AMC_PRICE_COLS).order('display_order'),
    ]);
    if (services.error) throw new Error(`Failed to load services: ${services.error.message}`);
    if (plans.error) throw new Error(`Failed to load AMC plans: ${plans.error.message}`);
    return {
      services: ((services.data ?? []) as any[]).map(mapServicePrice),
      amcPlans: ((plans.data ?? []) as any[]).map(mapAmcPrice),
    };
  }

  /**
   * Saves one service row. The write only lands if updated_at is still exactly what the editor loaded
   * (the string is passed through untouched, microseconds included); otherwise 409 PRICE_CHANGED.
   * The database triggers bump catalog_meta.version, which queues the ESS_REVALIDATE message for the website.
   */
  async updateServicePrice(
    code: string,
    body: { expectedUpdatedAt: string; name?: string; basePrice?: number | null; gstRatePercent?: number },
    actor: EssActor
  ) {
    const supabase = getSupabaseClient();
    const { data: current, error: readErr } = await supabase.from('service_catalog_items').select(SERVICE_PRICE_COLS).eq('code', code).maybeSingle();
    if (readErr) dbFail('read the service', readErr);
    if (!current) throw new NotFoundError(`Service ${code} not found`);

    const quoteOnly = current.pricing_model === 'QUOTE_AFTER_DIAGNOSIS';
    if (body.basePrice !== undefined) {
      if (quoteOnly && body.basePrice !== null) {
        throw new ValidationError('This service is quote after diagnosis, so it has no price. Leave the price empty.');
      }
      if (!quoteOnly && body.basePrice === null) {
        throw new ValidationError('This service needs a price. Only quote after diagnosis services can have none.');
      }
    }
    // The services table only accepts 0 to 28 percent GST and names of 2 to 120 characters.
    if (body.gstRatePercent !== undefined && body.gstRatePercent > 28) {
      throw new ValidationError('GST for a service can be 0, 5, 12, 18 or 28 percent.');
    }
    if (body.name !== undefined && body.name.length > 120) {
      throw new ValidationError('A service name can be at most 120 characters.');
    }

    const patch: Record<string, unknown> = {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const change = (key: string, column: string, next: unknown, prev: unknown) => {
      patch[column] = next;
      if (next === prev) return; // saved (moves updated_at) but not listed as a change
      before[key] = prev;
      after[key] = next;
    };
    if (body.name !== undefined) change('name', 'name', body.name, current.name);
    if (body.basePrice !== undefined) change('basePrice', 'base_price', body.basePrice, numOrNull(current.base_price));
    if (body.gstRatePercent !== undefined) change('gstRatePercent', 'gst_rate_percent', body.gstRatePercent, Number(current.gst_rate_percent));

    // updated_at is moved by the table's own trigger.
    const { data, error } = await supabase
      .from('service_catalog_items')
      .update(patch)
      .eq('code', code)
      .eq('updated_at', body.expectedUpdatedAt)
      .select(SERVICE_PRICE_COLS);
    if (error) dbFail('save the price', error);
    const saved = ((data ?? []) as any[])[0];
    if (!saved) {
      const { data: still } = await supabase.from('service_catalog_items').select('code').eq('code', code).maybeSingle();
      if (!still) throw new NotFoundError(`Service ${code} not found`);
      throw new PriceChangedError();
    }
    catalogService.markStale();
    await logActivity({
      actorProfileId: actor.profileId,
      action: 'ESS_PRICE_UPDATED',
      entityType: 'CATALOG',
      entityId: null,
      details: { type: 'SERVICE', code, before, after },
    });
    return mapServicePrice(saved);
  }

  /** Same rules as updateServicePrice for one AMC plan. Existing AMC contracts keep their own amounts. */
  async updateAmcPrice(
    code: string,
    body: {
      expectedUpdatedAt: string;
      name?: string;
      rates?: Partial<Record<AmcRateKey, number | null>>;
      gstRatePercent?: number;
    },
    actor: EssActor
  ) {
    const supabase = getSupabaseClient();
    // The code is the public code the catalog shows, else the plan code.
    let { data: current, error: readErr } = await supabase.from('amc_plans').select(AMC_PRICE_COLS).eq('public_code', code).maybeSingle();
    if (readErr) dbFail('read the plan', readErr);
    if (!current) {
      ({ data: current, error: readErr } = await supabase.from('amc_plans').select(AMC_PRICE_COLS).eq('plan_code', code).is('public_code', null).maybeSingle());
      if (readErr) dbFail('read the plan', readErr);
    }
    if (!current) throw new NotFoundError(`AMC plan ${code} not found`);

    const patch: Record<string, unknown> = {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    if (body.name !== undefined) {
      patch.name = body.name;
      if (body.name !== current.name) {
        before.name = current.name;
        after.name = body.name;
      }
    }
    if (body.gstRatePercent !== undefined) {
      patch.gst_rate_percent = body.gstRatePercent;
      if (body.gstRatePercent !== Number(current.gst_rate_percent)) {
        before.gstRatePercent = Number(current.gst_rate_percent);
        after.gstRatePercent = body.gstRatePercent;
      }
    }
    const next: Record<AmcRateKey, number | null> = {
      splitSmall: numOrNull(current.rate_split_small), splitLarge: numOrNull(current.rate_split_large),
      windowSmall: numOrNull(current.rate_window_small), windowLarge: numOrNull(current.rate_window_large), flat: numOrNull(current.rate_flat),
    };
    const beforeRates: Record<string, number | null> = {};
    const afterRates: Record<string, number | null> = {};
    for (const key of Object.keys(AMC_RATE_COLUMNS) as AmcRateKey[]) {
      const value = body.rates?.[key];
      if (value === undefined) continue;
      patch[AMC_RATE_COLUMNS[key]] = value;
      if (value !== next[key]) {
        beforeRates[key] = next[key];
        afterRates[key] = value;
      }
      next[key] = value;
    }
    if (Object.keys(afterRates).length > 0) {
      before.rates = beforeRates;
      after.rates = afterRates;
    }
    if (current.pricing_model === 'FLAT_PER_UNIT') {
      if (next.flat === null) throw new ValidationError('A flat price plan must keep its flat price.');
    } else if (current.pricing_model === 'TIERED_TONNAGE') {
      if (![next.splitSmall, next.splitLarge, next.windowSmall, next.windowLarge].some((v) => v !== null)) {
        throw new ValidationError('A tonnage plan must keep at least one rate.');
      }
    }

    // amc_plans has no trigger that moves updated_at, so this save does it.
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase
      .from('amc_plans')
      .update(patch)
      .eq('id', current.id)
      .eq('updated_at', body.expectedUpdatedAt)
      .select(AMC_PRICE_COLS);
    if (error) dbFail('save the price', error);
    const saved = ((data ?? []) as any[])[0];
    if (!saved) {
      const { data: still } = await supabase.from('amc_plans').select('id').eq('id', current.id).maybeSingle();
      if (!still) throw new NotFoundError(`AMC plan ${code} not found`);
      throw new PriceChangedError();
    }
    catalogService.markStale();
    await logActivity({
      actorProfileId: actor.profileId,
      action: 'ESS_PRICE_UPDATED',
      entityType: 'CATALOG',
      entityId: null,
      details: { type: 'AMC', code, before, after },
    });
    return mapAmcPrice(saved);
  }

  /* ---------------------------------------------------------------- service areas */

  async listAreas() {
    const { data, error } = await getSupabaseClient()
      .from('service_areas')
      .select('pincode_prefix, label, is_active, notes, updated_at')
      .order('pincode_prefix');
    if (error) throw new Error(`Failed to load service areas: ${error.message}`);
    return ((data ?? []) as any[]).map((a) => ({
      pincodePrefix: a.pincode_prefix, label: a.label, isActive: Boolean(a.is_active), notes: a.notes ?? null, updatedAt: a.updated_at,
    }));
  }

  async upsertArea(input: { pincodePrefix: string; label: string; isActive: boolean; notes?: string | null }, actor: EssActor) {
    const { error } = await getSupabaseClient()
      .from('service_areas')
      .upsert(
        { pincode_prefix: input.pincodePrefix, label: input.label, is_active: input.isActive, notes: input.notes ?? null, updated_at: new Date().toISOString() },
        { onConflict: 'pincode_prefix' }
      );
    if (error) dbFail('save the service area', error);
    await logActivity({
      actorProfileId: actor.profileId,
      action: 'ESS_SERVICE_AREA_SAVED',
      entityType: 'SERVICE_AREA',
      entityId: null,
      details: input,
    });
    return this.listAreas();
  }

  async deleteArea(prefix: string, actor: EssActor) {
    const { data, error } = await getSupabaseClient().from('service_areas').delete().eq('pincode_prefix', prefix).select('id');
    if (error) dbFail('remove the service area', error);
    if (!data || data.length === 0) throw new NotFoundError('Service area not found');
    await logActivity({
      actorProfileId: actor.profileId,
      action: 'ESS_SERVICE_AREA_REMOVED',
      entityType: 'SERVICE_AREA',
      entityId: null,
      details: { pincodePrefix: prefix },
    });
    return this.listAreas();
  }

  /* ---------------------------------------------------------------- users & roles */

  async listUsers() {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase
      .from('app_role_grants')
      .select('id, role, granted_at, profile:profiles!app_role_grants_profile_id_fkey(id, full_name, email)')
      .is('revoked_at', null)
      .order('granted_at');
    if (error) throw new Error(`Failed to load ESS users: ${error.message}`);
    return ((data ?? []) as any[]).map((g) => {
      const p = Array.isArray(g.profile) ? g.profile[0] : g.profile;
      return { grantId: g.id, role: g.role as EssRole, grantedAt: g.granted_at, profileId: p?.id, name: p?.full_name ?? null, email: p?.email ?? null };
    });
  }

  /**
   * Gives an ESS role to a person by email. If they have no account yet, one is created with a
   * one-time password that is returned ONCE (the ESS admin passes it on; they change it at first sign-in).
   */
  async grantRole(input: { email: string; fullName?: string; role: EssRole }, actor: EssActor) {
    const supabase = getSupabaseClient();
    let temporaryPassword: string | null = null;

    // Exact match only: an unescaped `_` or `%` in the email would match (and grant a role to) someone else.
    const wanted = input.email.trim().toLowerCase();
    if (hasUnescapableWildcard(wanted)) throw new ValidationError('The email address cannot contain "*".');
    const { data: matches, error: pErr } = await supabase
      .from('profiles')
      .select('id, email, full_name')
      .ilike('email', likeLiteral(wanted))
      .limit(2);
    if (pErr) throw new Error(`Failed to look up the account: ${pErr.message}`);
    const exact = ((matches ?? []) as Array<{ id: string; email: string | null; full_name: string | null }>).filter(
      (p) => (p.email ?? '').trim().toLowerCase() === wanted
    );
    if (exact.length > 1) throw new ConflictError('More than one account has this email. Ask PYS Admin to fix it.');
    let profile: { id: string; email: string | null; full_name: string | null } | null = exact[0] ?? null;

    if (!profile) {
      temporaryPassword = `${randomBytes(9).toString('base64url')}-${randomBytes(2).toString('hex')}`;
      const { data: created, error: cErr } = await supabase.auth.admin.createUser({
        email: input.email,
        password: temporaryPassword,
        email_confirm: true,
        user_metadata: { full_name: input.fullName ?? null, must_change_password: true, created_for: 'ESS_ADMIN_AREA' },
      });
      if (cErr || !created?.user) {
        if (/already|registered|exists/i.test(cErr?.message ?? '')) {
          throw new ConflictError('An account with this email exists but has no profile. Ask PYS Admin to fix it.');
        }
        throw new Error(`Failed to create the account: ${cErr?.message ?? 'unknown error'}`);
      }
      const { data: newProfile, error: npErr } = await supabase
        .from('profiles')
        .upsert({ id: created.user.id, email: input.email, full_name: input.fullName ?? input.email.split('@')[0] }, { onConflict: 'id' })
        .select('id, email, full_name')
        .single();
      if (npErr) throw new Error(`Failed to create the profile: ${npErr.message}`);
      profile = newProfile;
    }

    const { error: gErr } = await supabase
      .from('app_role_grants')
      .insert({ profile_id: (profile as any).id, role: input.role, granted_by: actor.profileId });
    if (gErr) {
      if ((gErr as any).code === '23505') throw new ConflictError('This person already has that role.');
      if (isSellerUserRefusal(gErr)) throw new ConflictError(SELLER_USER_NO_ESS_ROLE);
      dbFail('give the role', gErr);
    }
    await logActivity({
      actorProfileId: actor.profileId,
      action: 'ESS_ROLE_GRANTED',
      entityType: 'PROFILE',
      entityId: (profile as any).id,
      details: { role: input.role, email: input.email, accountCreated: Boolean(temporaryPassword) },
    });
    return { users: await this.listUsers(), temporaryPassword };
  }

  async revokeRole(grantId: string, actor: EssActor) {
    const supabase = getSupabaseClient();
    const { data: grant, error } = await supabase
      .from('app_role_grants')
      .select('id, profile_id, role, revoked_at')
      .eq('id', grantId)
      .maybeSingle();
    if (error) throw new Error(`Failed to load the role: ${error.message}`);
    if (!grant || (grant as any).revoked_at) throw new NotFoundError('Role not found');
    if ((grant as any).profile_id === actor.profileId && (grant as any).role === 'ESS_ADMIN' && !actor.isPysAdmin) {
      throw new BadRequestError('You cannot remove your own ESS Admin role. Ask another ESS Admin.');
    }
    const { error: uErr } = await supabase
      .from('app_role_grants')
      .update({ revoked_at: new Date().toISOString(), revoked_by: actor.profileId })
      .eq('id', grantId);
    if (uErr) dbFail('remove the role', uErr);
    await logActivity({
      actorProfileId: actor.profileId,
      action: 'ESS_ROLE_REVOKED',
      entityType: 'PROFILE',
      entityId: (grant as any).profile_id,
      details: { role: (grant as any).role },
    });
    return this.listUsers();
  }
}

export const essAdminService = new EssAdminService();
