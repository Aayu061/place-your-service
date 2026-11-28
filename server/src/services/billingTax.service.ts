/**
 * S11c: GST settings and the tax snapshot every new bill is created with (see domain/gst.ts).
 *
 * Every place that creates a bill calls createBillWithTax(), which works out the tax from the
 * settings (or the staff member's choice for that bill), and stores it through the
 * create_payment_record_with_tax RPC. Invoices read the stored snapshot, never these settings.
 */
import { getSupabaseClient } from '../lib/supabase.js';
import { BadRequestError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import {
  computeBillTax,
  DEFAULT_GST_SETTINGS,
  GstInputError,
  supplyTypeFor,
  SUPPLY_TYPES,
  TAX_TREATMENTS,
  validateGstSettings,
  type BillKind,
  type BillTax,
  type GstSettings,
  type SupplyType,
  type TaxTreatment,
} from '../domain/gst.js';

/** What staff may choose for one bill. Anything left out comes from the settings. */
export interface BillTaxChoice {
  treatment?: TaxTreatment;
  ratePercent?: number;
  supplyType?: SupplyType;
}

export function parseBillTaxChoice(raw: unknown): BillTaxChoice | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object') throw new BadRequestError('The GST choice for this bill is not valid.');
  const r = raw as Record<string, unknown>;
  const choice: BillTaxChoice = {};
  if (r.treatment !== undefined) {
    if (!TAX_TREATMENTS.includes(r.treatment as TaxTreatment)) throw new BadRequestError('Choose GST included, GST added, or no GST.');
    choice.treatment = r.treatment as TaxTreatment;
  }
  if (r.ratePercent !== undefined) {
    if (typeof r.ratePercent !== 'number') throw new BadRequestError('The GST rate must be a number.');
    choice.ratePercent = r.ratePercent;
  }
  if (r.supplyType !== undefined) {
    if (!SUPPLY_TYPES.includes(r.supplyType as SupplyType)) throw new BadRequestError('Choose within the state or another state.');
    choice.supplyType = r.supplyType as SupplyType;
  }
  return choice;
}

export const billingTaxService = {
  async getSettings(): Promise<GstSettings> {
    try {
      const { data, error } = await getSupabaseClient().from('billing_settings').select('gst').eq('id', 1).maybeSingle();
      if (error) throw error;
      if (data?.gst) return validateGstSettings(data.gst);
    } catch (err) {
      logger.warn('GST settings could not be read; using the built-in defaults', { outcome: 'gst_settings_fallback', error: err });
    }
    return DEFAULT_GST_SETTINGS;
  },

  async saveSettings(raw: unknown, actorId: string): Promise<GstSettings> {
    let settings: GstSettings;
    try {
      settings = validateGstSettings(raw);
    } catch (err) {
      if (err instanceof GstInputError) throw new BadRequestError(err.message);
      throw err;
    }
    const { error } = await getSupabaseClient()
      .from('billing_settings')
      .upsert({ id: 1, gst: settings, updated_at: new Date().toISOString(), updated_by: actorId }, { onConflict: 'id' });
    if (error) {
      logger.error('GST settings could not be saved', { error });
      throw new BadRequestError('The GST settings could not be saved. Please try again.');
    }
    return settings;
  },

  /**
   * The tax for a new bill: the staff member's choice where given, else the default for the bill type.
   * Within the state / another state comes from the customer's state.
   *
   * Owner decision (28 Nov 2026): AMC bills use the AMC default from the settings (18%), NOT the
   * gst_rate_percent stored on AMC plans (28% / 0% on staging, unverified). AMC maintenance is a
   * service (SAC 9987); the accountant confirms the classification of every plan before production.
   */
  async resolveTax(params: { kind: BillKind; amount: number; customerId: string; choice?: BillTaxChoice }): Promise<BillTax> {
    const settings = await this.getSettings();
    const base = settings.defaults[params.kind];
    const treatment = params.choice?.treatment ?? base.treatment;
    const ratePercent = params.choice?.ratePercent ?? base.ratePercent;

    let supplyType = params.choice?.supplyType;
    if (!supplyType && treatment !== 'NONE') {
      const { data } = await getSupabaseClient().from('customers').select('state').eq('id', params.customerId).maybeSingle();
      supplyType = supplyTypeFor((data as { state?: string | null } | null)?.state, settings.homeStateCode);
    }

    try {
      return computeBillTax({ amount: params.amount, treatment, ratePercent, supplyType }, settings);
    } catch (err) {
      if (err instanceof GstInputError) throw new BadRequestError(err.message);
      throw err;
    }
  },

  /** Creates the bill with its tax snapshot; returns the new payment id. */
  async createBillWithTax(params: {
    paymentNumber: string;
    customerId: string;
    serviceRequestId: string | null;
    amcId: string | null;
    actorId: string | null;
    tax: BillTax;
  }): Promise<{ data: string | null; error: { code?: string; message?: string } | null }> {
    const { data, error } = await getSupabaseClient().rpc('create_payment_record_with_tax', {
      p_payment_number: params.paymentNumber,
      p_customer_id: params.customerId,
      p_service_request_id: params.serviceRequestId,
      p_amc_id: params.amcId,
      p_actor_profile_id: params.actorId,
      p_tax: params.tax,
    });
    return { data: (data as string | null) ?? null, error };
  },
};
