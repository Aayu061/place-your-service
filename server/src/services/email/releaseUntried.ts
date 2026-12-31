import { getSupabaseClient } from '../../lib/supabase.js';
import { logger } from '../../utils/logger.js';

/**
 * Puts a claimed email back in its queue when the open breaker stopped it before anything was sent: PENDING again,
 * with the attempt given back. If this fails, the claim function frees the row after 10 minutes.
 */
export async function releaseUntriedEmail(
  table: 'email_deliveries' | 'service_report_email_deliveries',
  id: string,
  claimedAttempt: number
): Promise<void> {
  const { error } = await getSupabaseClient()
    .from(table)
    .update({ status: 'PENDING', attempt_count: Math.max(claimedAttempt - 1, 0), updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'SENDING');
  if (error) logger.error('Could not put an untried email back in the queue', { table, deliveryId: id, error: error.message });
}
