/**
 * S12 / E2: delete internet-address fingerprints that are no longer needed.
 *
 * ESS turns a visitor's IP address into a salted one-way fingerprint (sha256) before sending it to PYS; PYS never
 * sees the address. A fingerprint is still pseudonymous personal data, so it is kept only as long as it is useful:
 *  - web_intakes.client_ip_hash: stored with every website request to spot form abuse. Cleared after
 *    INTAKE_IP_FINGERPRINT_DAYS. Nothing reads it later; the rest of the request is kept as before.
 *  - tracking_lookup_failures: failed-tracking counters keyed by a fingerprint. Rows that are no longer locked and
 *    were last touched more than TRACKING_FAILURE_DAYS ago are deleted.
 *  - web_intakes with status REJECTED: the whole request is deleted REJECTED_REQUEST_DAYS after the rejection (owner,
 *    27 Dec 2026). Waiting, approved, spam and duplicate requests are not touched.
 *  - service_requests with status CANCELLED: deleted CANCELLED_REQUEST_DAYS after the cancelling (owner, 2 Jan 2027),
 *    with their cancelled visits and the website form they came from. One with a bill, a service report, a visit that
 *    was not cancelled, an AMC or warranty visit, or a product or AMC plan on the form is kept whole.
 *  - customer_portal_visitor_limits (sign-in limiter) already deletes itself after 2 days (migration 20261127).
 *
 * PROPOSED periods (privacy notice v3, question Q5): to be confirmed by the owner and the legal reviewer before
 * release. Changing a number here is the whole change.
 */
import { getSupabaseClient } from '../lib/supabase.js';
import { logger } from '../utils/logger.js';

export const INTAKE_IP_FINGERPRINT_DAYS = 30;
export const TRACKING_FAILURE_DAYS = 2;
export const REJECTED_REQUEST_DAYS = 30;
export const CANCELLED_REQUEST_DAYS = 30;
/** At most this many in one run; the next run (ten minutes later) takes the rest. */
const REJECTED_BATCH = 100;
// Kept requests are read again each run, so 100 or more old kept ones would hold up the rest; page through them then.
const CANCELLED_BATCH = 100;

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

  /**
   * Deletes rejected website requests for good, with their lines (web_intake_items goes with its request).
   * Returns how many, or null when a step failed (then nothing was deleted; the next run tries again).
   */
  async purgeRejectedRequests(now = new Date()): Promise<number | null> {
    const supabase = getSupabaseClient();
    const before = daysAgo(now, REJECTED_REQUEST_DAYS);
    const failed = (step: string) => {
      logger.warn('Old rejected requests could not be deleted', { outcome: `rejected_purge_${step}_failed` });
      return null;
    };

    // reviewed_at is the time of the rejection. Without one, "older than" is never true and the request stays.
    const old = await supabase
      .from('web_intakes')
      .select('id')
      .eq('status', 'REJECTED')
      .lt('reviewed_at', before)
      .order('reviewed_at', { ascending: true })
      .limit(REJECTED_BATCH);
    if (old.error) return failed('read');
    const ids = ((old.data ?? []) as Array<{ id: string }>).map((r) => r.id);
    if (!ids.length) return 0;

    // A seller keeps the request it was made from; one such request would make the whole delete fail.
    const sellers = await supabase.from('sellers').select('created_from_intake_id').in('created_from_intake_id', ids);
    if (sellers.error) return failed('sellers');
    const kept = new Set(((sellers.data ?? []) as Array<{ created_from_intake_id: string }>).map((r) => r.created_from_intake_id));
    const free = ids.filter((id) => !kept.has(id));
    if (!free.length) return 0;

    // The conditions are said again, so that the delete itself never takes anything but an old rejected request.
    const gone = await supabase
      .from('web_intakes')
      .delete()
      .in('id', free)
      .eq('status', 'REJECTED')
      .lt('reviewed_at', before)
      .select('id');
    if (gone.error) return failed('delete');
    const count = gone.data?.length ?? 0;
    if (count) logger.info('Old rejected requests deleted', { count });
    return count;
  },

  /**
   * Deletes cancelled service requests for good, see the top of this file for what goes and what is kept.
   * Returns how many, or null when a step failed. The request goes last: after a failure the next run finishes it.
   */
  async purgeCancelledRequests(now = new Date()): Promise<number | null> {
    const supabase = getSupabaseClient();
    const before = daysAgo(now, CANCELLED_REQUEST_DAYS);
    const failed = (step: string) => {
      logger.warn('Old cancelled requests could not be deleted', { outcome: `cancelled_purge_${step}_failed` });
      return null;
    };

    // Without a cancelling date "older than" is never true and the request stays.
    const old = await supabase
      .from('service_requests')
      .select('id')
      .eq('status', 'CANCELLED')
      .lt('cancelled_at', before)
      .order('cancelled_at', { ascending: true })
      .limit(CANCELLED_BATCH);
    if (old.error) return failed('read');
    const ids = ((old.data ?? []) as Array<{ id: string }>).map((r) => r.id);
    if (!ids.length) return 0;

    const [visits, reports, bills, forms] = await Promise.all([
      supabase.from('service_schedules').select('id, service_request_id, status, amc_id, is_warranty').in('service_request_id', ids),
      supabase.from('service_reports').select('service_request_id').in('service_request_id', ids),
      supabase.from('payments').select('service_request_id').in('service_request_id', ids),
      supabase.from('web_intakes').select('id, service_request_id, items:web_intake_items(item_type)').in('service_request_id', ids),
    ]);
    if (visits.error || reports.error || bills.error || forms.error) return failed('links');

    const keep = new Set<string>();
    const requestOf = new Map<string, string>();
    for (const r of [...(reports.data ?? []), ...(bills.data ?? [])] as Array<{ service_request_id: string }>) keep.add(r.service_request_id);
    for (const v of (visits.data ?? []) as any[]) {
      requestOf.set(v.id, v.service_request_id);
      if (!['CANCELLED', 'RESCHEDULED'].includes(v.status) || v.amc_id || v.is_warranty) keep.add(v.service_request_id);
    }
    for (const f of (forms.data ?? []) as any[]) {
      if ((f.items ?? []).some((i: any) => i.item_type !== 'SERVICE')) keep.add(f.service_request_id);
    }

    // A report can also point at the visit only, or have asked for the visit as its follow-up.
    const visitIds = [...requestOf.keys()];
    if (visitIds.length) {
      const [onVisit, followUps] = await Promise.all([
        supabase.from('service_reports').select('service_schedule_id').in('service_schedule_id', visitIds),
        supabase.from('service_report_follow_up_scopes').select('follow_up_schedule_id').in('follow_up_schedule_id', visitIds),
      ]);
      if (onVisit.error || followUps.error) return failed('reports');
      for (const r of (onVisit.data ?? []) as any[]) keep.add(requestOf.get(r.service_schedule_id)!);
      for (const r of (followUps.data ?? []) as any[]) keep.add(requestOf.get(r.follow_up_schedule_id)!);
    }

    const free = ids.filter((id) => !keep.has(id));
    if (!free.length) return 0;

    const form = await supabase.from('web_intakes').delete().in('service_request_id', free).select('id');
    if (form.error) return failed('form');
    const visit = await supabase
      .from('service_schedules')
      .delete()
      .in('service_request_id', free)
      .in('status', ['CANCELLED', 'RESCHEDULED'])
      .select('id');
    if (visit.error) return failed('visits');
    const gone = await supabase
      .from('service_requests')
      .delete()
      .in('id', free)
      .eq('status', 'CANCELLED')
      .lt('cancelled_at', before)
      .select('id');
    if (gone.error) return failed('delete');
    const count = gone.data?.length ?? 0;
    if (count) logger.info('Old cancelled requests deleted', { count });
    return count;
  },
};
