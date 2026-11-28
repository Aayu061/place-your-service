/**
 * S12 / E2: delete internet-address fingerprints that are no longer needed.
 *
 * ESS turns a visitor's IP address into a salted one-way fingerprint (sha256) before sending it to PYS; PYS never
 * sees the address. A fingerprint is still pseudonymous personal data, so it is kept only as long as it is useful:
 *  - web_intakes.client_ip_hash: stored with every website request to spot form abuse. Cleared after
 *    INTAKE_IP_FINGERPRINT_DAYS. Nothing reads it later; the rest of the request is kept as before.
 *  - tracking_lookup_failures: failed-tracking counters keyed by a fingerprint. Rows that are no longer locked and
 *    were last touched more than TRACKING_FAILURE_DAYS ago are deleted.
 *  - customer_portal_visitor_limits (sign-in limiter) already deletes itself after 2 days (migration 20261127).
 *
 * PROPOSED periods (privacy notice v3, question Q5): to be confirmed by the owner and the legal reviewer before
 * release. Changing a number here is the whole change.
 */
import { getSupabaseClient } from '../lib/supabase.js';
import { logger } from '../utils/logger.js';

export const INTAKE_IP_FINGERPRINT_DAYS = 30;
export const TRACKING_FAILURE_DAYS = 2;

const daysAgo = (now: Date, days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

export const privacyHousekeepingService = {
  /** Returns how many fingerprints were cleared / counters deleted (null when that step failed). */
  async purgeOldIpFingerprints(now = new Date()): Promise<{ intakes: number | null; trackingFailures: number | null }> {
    const supabase = getSupabaseClient();

    const intakes = await supabase
      .from('web_intakes')
      .update({ client_ip_hash: null })
      .lt('created_at', daysAgo(now, INTAKE_IP_FINGERPRINT_DAYS))
      .not('client_ip_hash', 'is', null)
      .select('id');
    if (intakes.error) logger.warn('Old request fingerprints could not be cleared', { outcome: 'privacy_purge_intake_ip_failed' });

    const tracking = await supabase
      .from('tracking_lookup_failures')
      .delete()
      .lt('updated_at', daysAgo(now, TRACKING_FAILURE_DAYS))
      .or(`locked_until.is.null,locked_until.lt.${now.toISOString()}`)
      .select('key_hash');
    if (tracking.error) logger.warn('Old tracking counters could not be removed', { outcome: 'privacy_purge_tracking_failed' });

    return {
      intakes: intakes.error ? null : (intakes.data?.length ?? 0),
      trackingFailures: tracking.error ? null : (tracking.data?.length ?? 0),
    };
  },
};
