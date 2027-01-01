import { getSupabaseClient } from '../lib/supabase.js';
import { logger } from './logger.js';

/**
 * A technician turns Busy when they set off for a job. Call this when a job ends (report sent, visit cancelled or
 * moved): with no other job under way they are Available again. Leave and off duty are never touched.
 * The job itself is already saved by then, so a fault here is only logged.
 */
export async function freeTechnicianIfIdle(technicianId: string | null | undefined): Promise<void> {
  if (!technicianId) return;
  try {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase
      .from('service_schedules')
      .select('id')
      .eq('technician_id', technicianId)
      .in('status', ['EN_ROUTE', 'IN_PROGRESS'])
      .limit(1);
    if (error) throw error;
    if (data && data.length > 0) return;
    const { error: updateError } = await supabase
      .from('technicians')
      .update({ status: 'AVAILABLE', updated_at: new Date().toISOString() })
      .eq('id', technicianId)
      .eq('status', 'BUSY');
    if (updateError) throw updateError;
  } catch (error) {
    logger.warn('Could not set the technician back to available', { error, technicianId });
  }
}
