import { getSupabaseClient } from '../../lib/supabase.js';
import { logger } from '../../utils/logger.js';
import { logActivity } from '../audit.service.js';
import { outboxService, OutboundEvent, OutboxOutcome, PermanentOutboxError } from '../outbox.service.js';
import { isSellerPortalEnabled } from './sellerPortal.js';

/**
 * S14 R2.3: after PYS approves a website enquiry, each outside seller with a working login gets its lines in the seller
 * area by itself. "Handed over" is `seller_notified_at`; it stays without a `seller_notified_by`, which is how an
 * automatic hand-over is told apart from a staff one. The customer email switch and event age rule do not apply here.
 * A lost event loses nothing: the line goes overdue and staff hand it over by hand.
 */
const EVENT_TYPE = 'SELLER_ENQUIRY_HANDOVER';

/** Called after an approval. Never throws: the approval has already happened. */
export async function queueEnquiryHandover(intakeId: string): Promise<void> {
  try {
    await outboxService.enqueue({
      eventType: EVENT_TYPE,
      aggregateType: 'WEB_INTAKE',
      aggregateId: intakeId,
      payload: { intakeId },
      idempotencyKey: `seller-handover:${intakeId}`,
    });
  } catch {
    logger.warn('Seller enquiry hand-over was not queued', { intakeId });
  }
}

/** An ACTIVE outside seller with at least one login that is not revoked and has its own password. */
async function canSeeEnquiries(sellerId: string): Promise<boolean> {
  const supabase = getSupabaseClient();
  const { data: seller, error } = await supabase.from('sellers').select('id, status, is_first_party').eq('id', sellerId).maybeSingle();
  if (error) throw new Error(`Failed to load the seller: ${error.message}`);
  if (!seller || (seller as any).status !== 'ACTIVE' || (seller as any).is_first_party === true) return false;
  const { data: users, error: usersError } = await supabase
    .from('seller_users')
    .select('id')
    .eq('seller_id', sellerId)
    .is('revoked_at', null)
    .eq('must_change_password', false);
  if (usersError) throw new Error(`Failed to load the seller users: ${usersError.message}`);
  return ((users as unknown[] | null) ?? []).length > 0;
}

/**
 * One guarded update per seller: only lines still waiting for a price and not yet handed over, so a retry after a
 * failure finishes the other sellers and leaves earlier times as they are.
 */
export async function handleEnquiryHandover(event: OutboundEvent): Promise<OutboxOutcome> {
  if (!isSellerPortalEnabled()) return 'SKIPPED';
  const intakeId = event.payload?.intakeId;
  if (typeof intakeId !== 'string' || !intakeId) throw new PermanentOutboxError(`${event.event_type} payload is missing intakeId`);

  const supabase = getSupabaseClient();
  const { data: intake, error: intakeError } = await supabase.from('web_intakes').select('id, status').eq('id', intakeId).maybeSingle();
  if (intakeError) throw new Error(`Failed to load web intake: ${intakeError.message}`);
  if ((intake as any)?.status !== 'APPROVED') return 'SKIPPED';

  const { data: lines, error: linesError } = await supabase
    .from('web_intake_items')
    .select('seller_id')
    .eq('intake_id', intakeId)
    .eq('item_type', 'PRODUCT')
    .eq('line_status', 'QUOTE_PENDING')
    .is('seller_notified_at', null);
  if (linesError) throw new Error(`Failed to load the enquiry lines: ${linesError.message}`);
  const sellerIds = [...new Set(((lines as Array<{ seller_id: string | null }> | null) ?? []).map((l) => l.seller_id))];

  let outcome: OutboxOutcome = 'SKIPPED';
  for (const sellerId of sellerIds) {
    if (!sellerId || !(await canSeeEnquiries(sellerId))) continue;
    const now = new Date().toISOString();
    const { data: stamped, error } = await supabase
      .from('web_intake_items')
      .update({ seller_notified_at: now, updated_at: now })
      .eq('intake_id', intakeId)
      .eq('seller_id', sellerId)
      .eq('item_type', 'PRODUCT')
      .eq('line_status', 'QUOTE_PENDING')
      .is('seller_notified_at', null)
      .select('id');
    if (error) throw new Error(`Failed to hand over the enquiry: ${error.message}`);
    const lineCount = ((stamped as unknown[] | null) ?? []).length;
    if (lineCount === 0) continue;
    // Logged per seller, straight after the write: a later failure does not lose it.
    await logActivity({
      actorKind: 'SYSTEM',
      sellerId,
      action: 'ESS_ENQUIRY_HANDED_OVER',
      entityType: 'WEB_INTAKE',
      entityId: intakeId,
      details: { sellerId, lineCount },
    });
    outcome = 'DONE';
  }
  return outcome;
}

export function registerEnquiryHandover(): void {
  outboxService.register(EVENT_TYPE, handleEnquiryHandover);
}
