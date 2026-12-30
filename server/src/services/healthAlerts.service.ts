import { getSupabaseClient } from '../lib/supabase.js';
import { logger } from '../utils/logger.js';
import { requestMetrics, type RequestAlert } from './requestMetrics.service.js';

export type HealthAlert = RequestAlert | 'JOBS_STUCK';
export interface HealthAlerts { ok: boolean; alerts: HealthAlert[] }

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * An email or event that has waited more than an hour, or was given up, in the last 24 hours. The 24 hours count from
 * its last change, so one that was given up does not alert for ever.
 */
async function jobsStuck(now: number): Promise<boolean> {
  const db = getSupabaseClient();
  const waitingSince = new Date(now - HOUR_MS).toISOString();
  const lastDay = new Date(now - 24 * HOUR_MS).toISOString();
  const emails = (table: string) =>
    db.from(table).select('id').eq('retryable', true).in('status', ['PENDING', 'SENDING', 'FAILED'])
      .lt('created_at', waitingSince).gt('updated_at', lastDay).limit(1);

  const results = await Promise.all([
    emails('email_deliveries'),
    emails('service_report_email_deliveries'),
    db.from('outbound_events').select('id').in('status', ['PENDING', 'PROCESSING', 'FAILED'])
      .lt('created_at', waitingSince).gt('updated_at', lastDay).limit(1),
    db.from('outbound_events').select('id').eq('status', 'DEAD').gt('updated_at', lastDay).limit(1),
  ]);
  const failed = results.find((r) => r.error);
  if (failed?.error) throw new Error(failed.error.message);
  return results.some((r) => (r.data ?? []).length > 0);
}

/** What GET /health/alerts answers. The address is public: names only, and at most one look at the database a minute. */
export class HealthAlertsService {
  private last: { at: number; stuck: Promise<boolean | null> } | null = null;

  async current(now = Date.now()): Promise<HealthAlerts> {
    if (!this.last || now - this.last.at >= MINUTE_MS) {
      this.last = {
        at: now,
        // null: the check itself failed. The reason is only for the log.
        stuck: jobsStuck(now).catch((err: unknown) => {
          logger.warn('The check for stuck jobs failed', { error: err instanceof Error ? err.message : String(err) });
          return null;
        }),
      };
    }
    const stuck = await this.last.stuck;
    const alerts: HealthAlert[] = [...requestMetrics.activeAlerts(new Date(now)), ...(stuck ? (['JOBS_STUCK'] as const) : [])];
    return { ok: alerts.length === 0 && stuck !== null, alerts };
  }
}

export const healthAlertsService = new HealthAlertsService();
