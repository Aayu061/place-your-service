import { getSupabaseClient } from '../lib/supabase.js';

/**
 * Hit counters in customer_portal_visitor_limits (migration 20261127000000). Keys are 64 hex character hashes made by
 * the caller, never an email or an address. A fixed window starts at a key's first hit; rows idle for 2 days are
 * deleted by the database function itself.
 */
const TABLE = 'customer_portal_visitor_limits';

/** The visitor fingerprint the website sends: 64 lowercase hex characters. Anything else is not used. */
export function isClientIpHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/** Counts one hit (atomic) and returns the hits in the current window. */
export async function recordVisitorHit(key: string, windowMinutes: number): Promise<number> {
  const { data, error } = await getSupabaseClient().rpc('record_portal_visitor_hit', {
    p_key_hash: key,
    p_window_minutes: windowMinutes,
  });
  if (error) throw new Error(`Failed to record the visitor limit: ${error.message}`);
  return Number(data ?? 0);
}

/** When the key's current window began (ms), or null when the key has no row. */
export async function visitorWindowStart(key: string): Promise<number | null> {
  const { data, error } = await getSupabaseClient().from(TABLE).select('window_started_at').eq('key_hash', key).maybeSingle();
  if (error) throw new Error(`Failed to check the visitor limit: ${error.message}`);
  const startedAt = (data as { window_started_at: string } | null)?.window_started_at;
  return startedAt ? new Date(startedAt).getTime() : null;
}

export async function clearVisitorKey(key: string): Promise<void> {
  const { error } = await getSupabaseClient().from(TABLE).delete().eq('key_hash', key);
  if (error) throw new Error(`Failed to clear the visitor limit: ${error.message}`);
}
