import { getSupabaseClient } from '../lib/supabase.js';
import { logger } from '../utils/logger.js';
import { ConflictError, NotFoundError, RequestAlreadySentError, ValidationError } from '../utils/errors.js';
import { nextBusinessNumber } from '../utils/businessNumber.js';
import { sanitizePostgrestFilterTerm } from '../utils/postgrestFilter.js';
import { logActivity } from './audit.service.js';
import { customerService } from './customer.service.js';
import { scheduleService } from './schedule.service.js';
import { catalogService } from './catalog.service.js';
import { amcPriceFor, PriceSnapshot, productPriceFor, servicePriceFor } from './basketPricing.js';
import { isMarketplaceEnabled, isSellable } from './marketplace/sellable.js';
import { queueEnquiryHandover } from './marketplace/enquiryHandover.js';
import { parseSubmitOutcome, requestFingerprint } from './intakeIdempotency.js';
import {
  ApproveIntakeInput,
  CreateIntakeInput,
  IntakeItemInput,
  ListIntakesQuery,
  RejectIntakeInput,
  todayIst,
} from '../validators/intake.validator.js';

/**
 * Website request intake (M5, table web_intakes, migration 20261118040000).
 * ESS posts requests here (signed); staff approve or reject them in PYS. Approval runs the
 * approve_web_intake RPC, which creates the customer / site / service request atomically.
 */

export const ESS_SOURCE_CHANNEL = 'EXTREME_SALES_SERVICES';

/** Submissions faster than this (form shown → submitted) look automated. */
const FAST_SUBMIT_MS = 3000;

const SLOT_TIMES: Record<string, { startTime: string; endTime: string; durationMinutes: number }> = {
  MORNING: { startTime: '09:00', endTime: '12:00', durationMinutes: 180 },
  AFTERNOON: { startTime: '12:00', endTime: '15:00', durationMinutes: 180 },
  EVENING: { startTime: '15:00', endTime: '18:00', durationMinutes: 180 },
};

const INTAKE_SELECT = [
  '*',
  'catalog:service_catalog_items!web_intakes_catalog_service_code_fkey(name)',
  'matched:customers!web_intakes_matched_customer_id_fkey(id, name, customer_code, customer_type)',
  'sr:service_requests!web_intakes_service_request_id_fkey(id, request_number)',
  'items:web_intake_items(id, line_no, item_type, catalog_service_code, amc_plan_code, product_id, item_name, quantity, ac_type, ac_tonnage, ac_brand, notes, price_snapshot, line_status, seller:sellers(seller_code, trade_name, legal_name))',
].join(', ');

export interface IntakeItemDto {
  id: string;
  lineNo: number;
  type: 'SERVICE' | 'AMC' | 'PRODUCT';
  serviceCode: string | null;
  amcPlanCode: string | null;
  productId: string | null;
  name: string;
  quantity: number;
  ac: { type: string | null; tonnage: number | null; brand: string | null };
  notes: string | null;
  price: PriceSnapshot | null;
  status: string;
  seller: { code: string; name: string } | null;
}

export interface IntakeDto {
  id: string;
  intakeNumber: string;
  trackingCode: string;
  kind: string;
  status: string;
  sourceChannel: string;
  externalReferenceId: string | null;
  contact: { name: string; phone: string; email: string | null };
  address: { line: string | null; area: string | null; landmark: string | null; city: string | null; pincode: string | null };
  ac: {
    type: string | null;
    brand: string | null;
    tonnage: number | null;
    inverter: string | null;
    ageYears: number | null;
    units: number | null;
  };
  request: {
    serviceCode: string | null;
    serviceName: string | null;
    amcPlanCode: string | null;
    message: string | null;
    preferredDate: string | null;
    preferredSlot: string | null;
  };
  consent: { privacy: boolean; marketing: boolean };
  spamScore: number;
  matchedCustomer: { id: string; name: string; customerCode: string; customerType: string } | null;
  review: { reviewedBy: string | null; reviewedAt: string | null; rejectionReason: string | null };
  serviceRequest: { id: string; requestNumber: string } | null;
  /** Basket lines (empty for single-item requests). */
  items: IntakeItemDto[];
  /** Sent by a customer signed in to their website account (linked before review; approval normally sets customer_id). */
  fromCustomerAccount: boolean;
  /** AMC_RENEWAL only: the contract the customer asked to renew (number etc. filled in on the detail read). */
  amcContract: { id: string; contractNumber: string | null; status: string | null; endDate: string | null } | null;
  createdAt: string;
}

/** Requests a signed-in customer sent from their website account: always for that customer, never a service visit. */
export const CUSTOMER_ACCOUNT_KINDS = ['AMC_RENEWAL', 'PROFILE_CHANGE'] as const;
export const isCustomerAccountKind = (kind: unknown): boolean => (CUSTOMER_ACCOUNT_KINDS as readonly unknown[]).includes(kind);

export interface IntakeCandidate {
  id: string;
  name: string;
  customerCode: string;
  phone: string;
  customerType: string;
}

export interface CreateIntakeResult {
  created: boolean;
  intakeNumber: string;
  trackingCode: string;
  status: string;
}

const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));

export function mapIntake(row: any): IntakeDto {
  const catalog = one(row.catalog);
  const matched = one(row.matched);
  const sr = one(row.sr);
  return {
    id: row.id,
    intakeNumber: row.intake_number,
    trackingCode: row.tracking_code,
    kind: row.kind,
    status: row.status,
    sourceChannel: row.source_channel,
    externalReferenceId: row.external_reference_id ?? null,
    contact: { name: row.contact_name, phone: row.contact_phone, email: row.contact_email ?? null },
    address: {
      line: row.address_line ?? null,
      area: row.area ?? null,
      landmark: row.landmark ?? null,
      city: row.city ?? null,
      pincode: row.pincode ?? null,
    },
    ac: {
      type: row.ac_type ?? null,
      brand: row.ac_brand ?? null,
      tonnage: num(row.ac_tonnage),
      inverter: row.ac_inverter ?? null,
      ageYears: num(row.ac_age_years),
      units: num(row.ac_units),
    },
    request: {
      serviceCode: row.catalog_service_code ?? null,
      serviceName: catalog?.name ?? null,
      amcPlanCode: row.amc_plan_code ?? null,
      message: row.message ?? null,
      preferredDate: row.preferred_date ?? null,
      preferredSlot: row.preferred_slot ?? null,
    },
    consent: { privacy: Boolean(row.consent_privacy), marketing: Boolean(row.consent_marketing) },
    spamScore: Number(row.spam_score ?? 0),
    matchedCustomer: matched
      ? { id: matched.id, name: matched.name, customerCode: matched.customer_code, customerType: matched.customer_type }
      : null,
    review: {
      reviewedBy: row.reviewed_by ?? null,
      reviewedAt: row.reviewed_at ?? null,
      rejectionReason: row.rejection_reason ?? null,
    },
    serviceRequest: sr ? { id: sr.id, requestNumber: sr.request_number } : null,
    items: ((row.items ?? []) as any[])
      .map((i): IntakeItemDto => {
        const seller = one(i.seller) as any;
        return {
          id: i.id,
          lineNo: Number(i.line_no),
          type: i.item_type,
          serviceCode: i.catalog_service_code ?? null,
          amcPlanCode: i.amc_plan_code ?? null,
          productId: i.product_id ?? null,
          name: i.item_name,
          quantity: Number(i.quantity ?? 1),
          ac: { type: i.ac_type ?? null, tonnage: num(i.ac_tonnage), brand: i.ac_brand ?? null },
          notes: i.notes ?? null,
          price: (i.price_snapshot as PriceSnapshot | null) ?? null,
          status: i.line_status,
          seller: seller ? { code: seller.seller_code, name: seller.trade_name || seller.legal_name } : null,
        };
      })
      .sort((a, b) => a.lineNo - b.lineNo),
    fromCustomerAccount: row.status === 'PENDING_REVIEW' && Boolean(row.customer_id) && row.customer_id === row.matched_customer_id,
    amcContract: row.amc_contract_id ? { id: row.amc_contract_id, contractNumber: null, status: null, endDate: null } : null,
    createdAt: row.created_at,
  };
}

/** Row for web_intake_items, minus intake_id (added after the intake row exists). */
interface BasketLineRow {
  line_no: number;
  item_type: IntakeItemInput['type'];
  catalog_service_code: string | null;
  amc_plan_code: string | null;
  product_id: string | null;
  seller_id: string | null;
  item_name: string;
  quantity: number;
  ac_type: string | null;
  ac_tonnage: number | null;
  ac_brand: string | null;
  notes: string | null;
  price_snapshot: PriceSnapshot | null;
}

/** Maps errors raised by approve_web_intake / reject_web_intake to API errors. */
function rpcError(error: { code?: string; message?: string }): Error {
  const message = error.message || 'Request failed';
  switch (error.code) {
    case '55000':
      return new ConflictError('This request has already been reviewed');
    case 'P0002':
      return new NotFoundError(message);
    case '22023':
    case '23514':
      return new ValidationError(message);
    case '23505':
      return new ConflictError('A service request already exists for this booking');
    default:
      return new Error(`Intake review failed: ${message}`);
  }
}

/** Start of today in India time, as an ISO timestamp. */
function startOfTodayIstIso(): string {
  return new Date(`${todayIst()}T00:00:00+05:30`).toISOString();
}

class IntakeService {
  /** Store a website request from ESS. Same externalReferenceId → returns the existing intake. */
  /**
   * `accountCustomerId`: the customer of a live website-account session that sent this request (resolved by PYS from
   * X-PYS-Customer-Session, never taken from the body). The request is then matched to that customer instead of by
   * phone, and the inbox shows it came from a signed-in customer.
   */
  async createFromEss(input: CreateIntakeInput, opts: { accountCustomerId?: string | null } = {}): Promise<CreateIntakeResult> {
    const supabase = getSupabaseClient();
    const extRef = input.externalReferenceId ?? null;

    // R9-2b: with a clientRequestId the RPC decides NEW / REPLAY / MISMATCH. An early reference lookup would answer an edited
    // retry (new content, same reference) with the old enquiry and drop the edit.
    // R9-15: an id that is already stored is settled first, before any catalogue check, so an identical retry replays the
    // original answer even after the product was unpublished or the switch went off. No row: carry on (the RPC settles a race).
    let fingerprint: string | null = null;
    if (input.clientRequestId) {
      fingerprint = requestFingerprint(input);
      const { data: stored, error: lookupError } = await supabase
        .from('web_intakes')
        .select('intake_number, tracking_code, status, request_fingerprint')
        .eq('client_request_id', input.clientRequestId)
        .maybeSingle();
      if (lookupError) throw new Error(`Failed to look up website request: ${lookupError.message}`);
      if (stored) {
        if (stored.request_fingerprint === fingerprint) {
          return { created: false, intakeNumber: stored.intake_number, trackingCode: stored.tracking_code, status: stored.status };
        }
        logger.warn('INTAKE_IDEMPOTENCY_MISMATCH', { kind: input.kind, clientRequestId: input.clientRequestId });
        throw new RequestAlreadySentError();
      }
    }

    if (extRef && !input.clientRequestId) {
      const existing = await this.findByExternalRef(extRef);
      if (existing) return { created: false, ...existing };
    }

    const serviceCode = input.request?.serviceCode ?? null;
    if (serviceCode) {
      const { data: item, error } = await supabase
        .from('service_catalog_items')
        .select('code, is_active')
        .eq('code', serviceCode)
        .maybeSingle();
      if (error) throw new Error(`Catalog lookup failed: ${error.message}`);
      if (!item || item.is_active === false) {
        throw new ValidationError('Request validation failed', [
          { field: 'request.serviceCode', message: 'Unknown service code', code: 'custom' },
        ]);
      }
    }

    const withLines = input.kind === 'BASKET' || input.kind === 'PRODUCT_ENQUIRY';
    const lines = withLines && input.items ? await this.resolveBasketLines(input.items, input.consent.noticeVersion) : [];

    const honeypotFilled = Boolean(input.meta?.honeypot && input.meta.honeypot.trim() !== '');
    let spamScore = 0;
    if (honeypotFilled) spamScore += 100;
    if (input.meta?.elapsedMs !== undefined && input.meta.elapsedMs < FAST_SUBMIT_MS) spamScore += 50;

    const row = {
      intake_number: await nextBusinessNumber('WEB_INTAKE', () => `WEB-${Date.now().toString(36).toUpperCase()}`),
      kind: input.kind,
      status: honeypotFilled ? 'SPAM' : 'PENDING_REVIEW',
      source_channel: ESS_SOURCE_CHANNEL,
      external_reference_id: extRef,
      contact_name: input.contact.name,
      contact_phone: input.contact.phone,
      contact_email: input.contact.email ?? null,
      address_line: input.address?.line ?? null,
      area: input.address?.area ?? null,
      landmark: input.address?.landmark ?? null,
      city: input.address?.city ?? null,
      pincode: input.address?.pincode ?? null,
      ac_type: input.ac?.type ?? null,
      ac_brand: input.ac?.brand ?? null,
      ac_tonnage: input.ac?.tonnage ?? null,
      ac_inverter: input.ac?.inverter ?? null,
      ac_age_years: input.ac?.ageYears ?? null,
      ac_units: input.ac?.units ?? 1,
      catalog_service_code: serviceCode,
      amc_plan_code: input.request?.amcPlanCode ?? null,
      message: input.request?.message ?? null,
      preferred_date: input.request?.preferredDate ?? null,
      preferred_slot: input.request?.preferredSlot ?? null,
      consent_privacy: input.consent.privacy,
      consent_marketing: input.consent.marketing ?? false,
      privacy_notice_version: input.consent.noticeVersion ?? null,
      spam_score: spamScore,
      client_ip_hash: input.meta?.clientIpHash ?? null,
      // Signed-in customer: linked to their record (the phone-match trigger only runs when this is empty).
      ...(opts.accountCustomerId ? { matched_customer_id: opts.accountCustomerId, customer_id: opts.accountCustomerId } : {}),
    };

    // One call stores the enquiry, every line and the trigger-queued outbox rows in one transaction (submit_web_intake), so a
    // failure leaves nothing behind and there is no compensating delete. The unique index on client_request_id inside it makes
    // two concurrent submits of one form race safely: exactly one enquiry is created.
    const clientRequestId = input.clientRequestId ?? null;
    const { data: result, error } = await supabase.rpc('submit_web_intake', {
      p_intake: row,
      p_items: lines,
      p_client_request_id: clientRequestId,
      p_fingerprint: clientRequestId ? fingerprint ?? requestFingerprint(input) : null,
    });

    if (error) {
      // Lost a race with the same booking: hand back the one that won.
      if ((error as any).code === '23505' && extRef && clientRequestId) {
        // One of the two ids was rotated and the other was not: refuse, say nothing about the stored enquiry.
        logger.warn('INTAKE_IDEMPOTENCY_MISMATCH', { kind: input.kind, clientRequestId });
        throw new RequestAlreadySentError();
      }
      if ((error as any).code === '23505' && extRef) {
        const existing = await this.findByExternalRef(extRef);
        if (existing) return { created: false, ...existing };
      }
      throw new Error(`Failed to store website request: ${error.message}`);
    }
    const outcome = parseSubmitOutcome(result);
    if (!outcome) throw new Error('Failed to store website request: unexpected result from submit_web_intake');

    if (outcome.kind === 'MISMATCH') {
      // Same form id, other contents: say nothing about the stored enquiry, and keep the payload out of the log.
      logger.warn('INTAKE_IDEMPOTENCY_MISMATCH', { kind: input.kind, clientRequestId });
      throw new RequestAlreadySentError();
    }

    const { intakeNumber, trackingCode, status } = outcome;
    if (outcome.kind === 'REPLAY') return { created: false, intakeNumber, trackingCode, status };

    logger.info('Website request received', { intakeNumber, kind: input.kind, items: lines.length, status, spamScore });
    return { created: true, intakeNumber, trackingCode, status };
  }

  /**
   * Checks every basket line against the live catalog / product list and records the price the
   * customer was shown. Unknown or withdrawn items fail the whole request (422) with the line path.
   */
  private async resolveBasketLines(items: IntakeItemInput[], noticeVersion?: string): Promise<BasketLineRow[]> {
    const catalog = await catalogService.getPublicCatalog();
    const productIds = [...new Set(items.filter((i) => i.type === 'PRODUCT').map((i) => i.productId!))];
    const products = new Map<string, any>();
    if (productIds.length > 0) {
      const { data, error } = await getSupabaseClient()
        .from('ess_products')
        .select('id, name, price, is_published, seller_id, seller:sellers!ess_products_seller_id_fkey(id, status, is_first_party)')
        .in('id', productIds);
      if (error) throw new Error(`Product lookup failed: ${error.message}`);
      for (const p of data ?? []) products.set((p as any).id, p);
    }
    // Read once per request: the same switch decision for every line of this basket.
    const marketplaceOn = isMarketplaceEnabled();

    const issues: Array<{ field: string; message: string; code: string }> = [];
    const rows: BasketLineRow[] = [];
    let outsideSellerLine = false;
    items.forEach((it, idx) => {
      const ac = it.ac ? { type: it.ac.type, tonnage: it.ac.tonnage } : undefined;
      const base = {
        line_no: idx + 1,
        item_type: it.type,
        catalog_service_code: null,
        amc_plan_code: null,
        product_id: null,
        seller_id: null,
        quantity: it.quantity ?? 1,
        ac_type: it.ac?.type ?? null,
        ac_tonnage: it.ac?.tonnage ?? null,
        ac_brand: it.ac?.brand ?? null,
        notes: it.notes ?? null,
      };
      if (it.type === 'SERVICE') {
        const svc = catalog.services.find((sv) => sv.code === it.serviceCode);
        if (!svc) {
          issues.push({ field: `items.${idx}.serviceCode`, message: 'Unknown service code', code: 'custom' });
          return;
        }
        rows.push({ ...base, catalog_service_code: svc.code, item_name: svc.name, price_snapshot: servicePriceFor(svc, ac) });
      } else if (it.type === 'AMC') {
        const wanted = String(it.amcPlanCode).toUpperCase();
        const plan = catalog.amcPlans.find(
          (pl) => pl.code?.toUpperCase() === wanted || pl.planCode?.toUpperCase() === wanted,
        );
        if (!plan) {
          issues.push({ field: `items.${idx}.amcPlanCode`, message: 'Unknown AMC plan', code: 'custom' });
          return;
        }
        rows.push({
          ...base,
          amc_plan_code: plan.code ?? plan.planCode,
          item_name: plan.name,
          price_snapshot: amcPriceFor(plan, ac),
        });
      } else {
        const prod = products.get(it.productId!);
        const seller = prod ? (one(prod.seller) as any) : null;
        // S14 F1: the same rule as the product list (essSite mapProduct); outside sellers need MARKETPLACE_ENABLED.
        if (!prod || !isSellable(prod, seller, marketplaceOn)) {
          issues.push({ field: `items.${idx}.productId`, message: 'This AC is no longer available', code: 'custom' });
          return;
        }
        if (seller && seller.is_first_party !== true) outsideSellerLine = true;
        rows.push({
          ...base,
          product_id: prod.id,
          seller_id: prod.seller_id ?? null,
          item_name: prod.name,
          price_snapshot: productPriceFor(prod.name, prod.price),
        });
      }
    });
    // S14 R1 (R9-1): the consent shown for an outside seller is versioned. PYS only needs a version to be recorded; ESS-web owns its value.
    if (outsideSellerLine && !noticeVersion?.trim()) {
      issues.push({ field: 'consent.noticeVersion', message: 'The privacy notice version is required when an AC is sold by an outside seller', code: 'custom' });
    }
    if (issues.length > 0) throw new ValidationError('Request validation failed', issues);
    return rows;
  }

  private async findByExternalRef(extRef: string): Promise<Omit<CreateIntakeResult, 'created'> | null> {
    const { data, error } = await getSupabaseClient()
      .from('web_intakes')
      .select('intake_number, tracking_code, status')
      .eq('source_channel', ESS_SOURCE_CHANNEL)
      .eq('external_reference_id', extRef)
      .maybeSingle();
    if (error) throw new Error(`Intake lookup failed: ${error.message}`);
    return data ? { intakeNumber: data.intake_number, trackingCode: data.tracking_code, status: data.status } : null;
  }

  async list(query: ListIntakesQuery & { hideRejected?: '1' }): Promise<{ items: IntakeDto[]; total: number; page: number; pageSize: number }> {
    const { page, pageSize } = query;
    let q: any = getSupabaseClient().from('web_intakes').select(INTAKE_SELECT, { count: 'exact' });
    if (query.status) q = q.eq('status', query.status);
    else if (query.hideRejected) q = q.neq('status', 'REJECTED');
    if (query.kind) q = q.eq('kind', query.kind);
    if (query.search) {
      const term = sanitizePostgrestFilterTerm(query.search);
      if (term) {
        const digits = term.replace(/\D/g, '');
        const parts = [
          `contact_name.ilike.*${term}*`,
          `contact_email.ilike.*${term}*`,
          `intake_number.ilike.*${term}*`,
          `tracking_code.ilike.*${term}*`,
        ];
        if (digits.length >= 4 && digits.length === term.replace(/[\s+-]/g, '').length) {
          parts.push(`phone_normalized.ilike.*${digits.slice(-10)}*`);
        }
        q = q.or(parts.join(','));
      }
    }
    const from = (page - 1) * pageSize;
    const { data, error, count } = await q.order('created_at', { ascending: query.status === 'PENDING_REVIEW' }).range(from, from + pageSize - 1);
    if (error) throw new Error(`Failed to list website requests: ${error.message}`);
    return { items: (data ?? []).map(mapIntake), total: count ?? 0, page, pageSize };
  }

  async stats(): Promise<{
    pending: number;
    approvedToday: number;
    rejectedToday: number;
    spam: number;
    oldestPendingAt: string | null;
  }> {
    const supabase = getSupabaseClient();
    const since = startOfTodayIstIso();
    const count = async (build: (q: any) => any): Promise<number> => {
      const { count: n, error } = await build(supabase.from('web_intakes').select('id', { count: 'exact', head: true }));
      if (error) throw new Error(`Failed to count website requests: ${error.message}`);
      return n ?? 0;
    };
    const [pending, approvedToday, rejectedToday, spam, oldest] = await Promise.all([
      count((q) => q.eq('status', 'PENDING_REVIEW')),
      count((q) => q.eq('status', 'APPROVED').gte('reviewed_at', since)),
      count((q) => q.eq('status', 'REJECTED').gte('reviewed_at', since)),
      count((q) => q.eq('status', 'SPAM')),
      supabase
        .from('web_intakes')
        .select('created_at')
        .eq('status', 'PENDING_REVIEW')
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle(),
    ]);
    if ((oldest as any).error) throw new Error(`Failed to read website requests: ${(oldest as any).error.message}`);
    return { pending, approvedToday, rejectedToday, spam, oldestPendingAt: (oldest as any).data?.created_at ?? null };
  }

  private async getRow(id: string): Promise<any> {
    const { data, error } = await getSupabaseClient().from('web_intakes').select(INTAKE_SELECT).eq('id', id).maybeSingle();
    if (error) throw new Error(`Failed to read website request: ${error.message}`);
    if (!data) throw new NotFoundError('Website request not found');
    return data;
  }

  async getById(id: string): Promise<IntakeDto & { candidates: IntakeCandidate[] }> {
    const row = await this.getRow(id);
    let candidates: IntakeCandidate[] = [];
    if (row.phone_normalized) {
      const { data, error } = await getSupabaseClient()
        .from('customers')
        .select('id, name, customer_code, phone, customer_type')
        .eq('phone_normalized', row.phone_normalized)
        .eq('is_active', true)
        .order('created_at', { ascending: true })
        .limit(10);
      if (error) throw new Error(`Failed to look up matching customers: ${error.message}`);
      candidates = (data ?? []).map((c: any) => ({
        id: c.id,
        name: c.name,
        customerCode: c.customer_code,
        phone: c.phone,
        customerType: c.customer_type,
      }));
    }
    const dto = mapIntake(row);
    // A renewal request shows which contract it is about. Read separately (not embedded in the list query) so the
    // inbox keeps working even where the column's relation is not known yet.
    if (dto.amcContract) {
      const { data: c, error } = await getSupabaseClient()
        .from('amc_contracts')
        .select('id, contract_number, status, end_date')
        .eq('id', dto.amcContract.id)
        .maybeSingle();
      if (error) logger.warn('Intake: renewal contract lookup failed', { intakeId: id });
      else if (c) dto.amcContract = { id: c.id, contractNumber: c.contract_number ?? null, status: c.status ?? null, endDate: c.end_date ?? null };
    }
    return { ...dto, candidates };
  }

  private async createsCustomer(
    intakeId: string,
    intake: { kind: string; phone_normalized?: string | null }
  ): Promise<boolean> {
    const supabase = getSupabaseClient();
    if (intake.kind === 'BASKET') {
      const { data, error } = await supabase.from('web_intake_items').select('item_type').eq('intake_id', intakeId);
      if (error) throw new Error(`Failed to read website request: ${error.message}`);
      if (!(data ?? []).some((i: any) => i.item_type === 'SERVICE' || i.item_type === 'AMC')) return false;
    } else if (intake.kind !== 'SERVICE_BOOKING' && intake.kind !== 'AMC_REQUEST') {
      return false;
    }
    if (!intake.phone_normalized) return true;
    const { data, error } = await supabase
      .from('customers')
      .select('id')
      .eq('phone_normalized', intake.phone_normalized)
      .eq('is_active', true)
      .limit(1);
    if (error) throw new Error(`Failed to look up matching customers: ${error.message}`);
    return !data?.length;
  }

  async approve(
    id: string,
    input: ApproveIntakeInput,
    actorProfileId: string | undefined,
    ipAddress?: string
  ): Promise<{
    intake: IntakeDto;
    serviceRequest: { id: string; requestNumber: string } | null;
    schedule: { id: string; scheduleNumber: string } | null;
    warning?: string;
  }> {
    // A request from a signed-in customer's account belongs to that customer: approving it cannot move it to
    // someone else, and it never books a visit (staff renew the contract / change the details themselves).
    const { data: current, error: readErr } = await getSupabaseClient()
      .from('web_intakes')
      .select('id, kind, customer_id, contact_email, phone_normalized')
      .eq('id', id)
      .maybeSingle();
    if (readErr) throw new Error(`Failed to read website request: ${readErr.message}`);
    // A missing request falls through: approve_web_intake answers "not found" (404) itself.
    if (current && isCustomerAccountKind(current.kind)) {
      if (input.customerId && current.customer_id && input.customerId !== current.customer_id) {
        throw new ValidationError('This request came from a customer\'s website account and stays with that customer.');
      }
      input = { ...input, customerId: current.customer_id ?? input.customerId, schedule: undefined };
    }
    // The RPC reuses a customer with the same phone, else creates one. Do not let that new customer take an
    // email someone else holds; staff pick the existing customer instead. (A basket may hold products only,
    // which creates no customer, so it is checked only when it books a visit.)
    const email = current?.contact_email?.trim().toLowerCase();
    if (current && email && !input.customerId && (await this.createsCustomer(id, current))) {
      await customerService.assertContactFree('email', { column: 'email', value: email });
    }
    const { data, error } = await getSupabaseClient().rpc('approve_web_intake', {
      p_intake_id: id,
      p_actor: actorProfileId ?? null,
      p_customer_id: input.customerId ?? null,
      p_request_type: input.requestType ?? null,
      p_priority: input.priority ?? 'MEDIUM',
      p_notes: input.notes ?? null,
    });
    if (error) throw rpcError(error);
    // S14 R2.3: only these kinds have product lines a seller may get. approve_web_intake queues nothing for an
    // AC-only enquiry, so the API queues its own event.
    if (current?.kind === 'PRODUCT_ENQUIRY' || current?.kind === 'BASKET') await queueEnquiryHandover(id);

    const result = (data ?? {}) as {
      serviceRequestId?: string | null;
      requestNumber?: string | null;
      customerId?: string | null;
      createdCustomer?: boolean;
    };
    const serviceRequest =
      result.serviceRequestId && result.requestNumber
        ? { id: result.serviceRequestId, requestNumber: result.requestNumber }
        : null;

    let schedule: { id: string; scheduleNumber: string } | null = null;
    let warning: string | undefined;
    if (input.schedule) {
      if (!serviceRequest) {
        warning = 'Approved. This request type has no service visit to schedule.';
      } else {
        try {
          const created = await scheduleService.createSchedule(
            {
              serviceRequestId: serviceRequest.id,
              scheduledDate: input.schedule.date,
              ...SLOT_TIMES[input.schedule.slot],
              technicianId: input.schedule.technicianId,
            },
            actorProfileId ?? '',
            ipAddress
          );
          schedule = { id: created.id, scheduleNumber: created.scheduleNumber };
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          logger.warn('Intake approved but scheduling failed', { intakeId: id, serviceRequestId: serviceRequest.id, reason });
          warning = `Approved, but the visit could not be scheduled: ${reason}`;
        }
      }
    }

    const intake = mapIntake(await this.getRow(id));
    await logActivity({
      actorProfileId: actorProfileId ?? null,
      action: 'WEB_INTAKE_APPROVED',
      entityType: 'WEB_INTAKE',
      entityId: id,
      details: {
        intakeNumber: intake.intakeNumber,
        kind: intake.kind,
        serviceRequestId: serviceRequest?.id ?? null,
        requestNumber: serviceRequest?.requestNumber ?? null,
        customerId: result.customerId ?? null,
        createdCustomer: Boolean(result.createdCustomer),
        scheduleId: schedule?.id ?? null,
      },
      ipAddress: ipAddress ?? null,
    });

    return { intake, serviceRequest, schedule, ...(warning ? { warning } : {}) };
  }

  async reject(
    id: string,
    input: RejectIntakeInput,
    actorProfileId: string | undefined,
    ipAddress?: string
  ): Promise<{ intake: IntakeDto }> {
    const { error } = await getSupabaseClient().rpc('reject_web_intake', {
      p_intake_id: id,
      p_actor: actorProfileId ?? null,
      p_status: input.status,
      p_reason: input.reason ?? null,
    });
    if (error) throw rpcError(error);

    const intake = mapIntake(await this.getRow(id));
    await logActivity({
      actorProfileId: actorProfileId ?? null,
      action: `WEB_INTAKE_${input.status}`,
      entityType: 'WEB_INTAKE',
      entityId: id,
      details: { intakeNumber: intake.intakeNumber, kind: intake.kind, status: input.status },
      ipAddress: ipAddress ?? null,
    });
    return { intake };
  }
}

export const intakeService = new IntakeService();
