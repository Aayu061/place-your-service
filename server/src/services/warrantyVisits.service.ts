import { getSupabaseClient } from '../lib/supabase.js';
import { getIstTodayIso } from '../utils/date.js';
import { logger } from '../utils/logger.js';
import { calculateWarrantyVisitDates } from '../utils/visitPlan.js';
import { amcService, computePlannedServiceTypes } from './amc.service.js';
import { logActivity } from './audit.service.js';

/**
 * The free visits of a warranty, as real visits in the schedule (service_schedules.is_warranty).
 *
 * PYS only kept the number ("2 services"), so they never showed in Schedules and nobody was reminded. They are made when
 * an AC is saved; `planMissing` also makes them for ACs that were saved before this existed.
 */

const OPEN = ['SCHEDULED', 'PLANNED', 'DUE', 'OVERDUE'];
/** Reason on visits PYS itself took away after a warranty change. One that staff cancelled stays cancelled. */
export const WARRANTY_CHANGED = 'WARRANTY_CHANGED';

interface VisitRow {
  id: string;
  visit_number: number;
  scheduled_date: string;
  planned_service_type: string | null;
  status: string;
  technician_id: string | null;
  updated_by: string | null;
  is_system_generated: boolean;
  cancellation_reason: string | null;
}

interface AssetRow {
  id: string;
  site_id: string;
  is_active: boolean;
  warranty_start_date: string | null;
  warranty_end_date: string | null;
  warranty_first_visit_date: string | null;
  total_warranty_services: number | null;
  dry_warranty_visits: number | null;
  jet_warranty_visits: number | null;
  pumpdown_warranty_visits: number | null;
  customer_sites: { customer_id: string } | null;
}

export interface WarrantyVisit {
  id: string;
  scheduleNumber: string;
  visitNumber: number;
  scheduledDate: string;
  plannedServiceType: string | null;
  status: string;
  technicianName: string | null;
}

/** No member of staff has changed it: PYS may still move it. (The start time says nothing: the database fills in 09:00.) */
const isUntouched = (v: VisitRow): boolean =>
  v.is_system_generated && OPEN.includes(v.status) && !v.technician_id && !v.updated_by;

const statusFor = (date: string, today: string): string => (date < today ? 'OVERDUE' : date === today ? 'DUE' : 'SCHEDULED');

function fail(step: string, error: { message?: string } | null): void {
  if (error) throw new Error(`${step}: ${error.message ?? 'database error'}`);
}

class WarrantyVisitsService {
  /**
   * Makes the schedule follow the warranty of one AC.
   * fill: only adds visits that are missing. change: also moves or removes visits nobody has planned yet.
   */
  async sync(assetId: string, mode: 'fill' | 'change', actorId: string | null = null): Promise<{ added: number; moved: number; removed: number }> {
    const db = getSupabaseClient();
    const { data, error } = await db
      .from('ac_assets')
      .select(
        'id, site_id, is_active, warranty_start_date, warranty_end_date, warranty_first_visit_date, total_warranty_services, ' +
          'dry_warranty_visits, jet_warranty_visits, pumpdown_warranty_visits, customer_sites(customer_id)'
      )
      .eq('id', assetId)
      .single();
    fail('Read AC', error);
    const asset = data as unknown as AssetRow;

    const { data: rowData, error: rowsError } = await db
      .from('service_schedules')
      .select('id, visit_number, scheduled_date, planned_service_type, status, technician_id, updated_by, is_system_generated, cancellation_reason')
      .eq('asset_id', assetId)
      .eq('is_warranty', true);
    fail('Read warranty visits', rowsError);
    const rows = ((rowData ?? []) as VisitRow[]).filter((v) => !(v.status === 'CANCELLED' && v.cancellation_reason === WARRANTY_CHANGED));

    const today = getIstTodayIso();
    const start = asset.warranty_start_date;
    const end = asset.warranty_end_date;
    const wanted = asset.is_active && start && end && end >= start && end >= today ? (asset.total_warranty_services ?? 0) : 0;

    const untouched = rows.filter(isUntouched);
    const kept = new Set((mode === 'change' ? rows.filter((v) => !isUntouched(v)) : rows).map((v) => v.visit_number));
    const numbers = Array.from({ length: wanted }, (_, i) => i + 1).filter((n) => !kept.has(n));

    const dateOf = new Map<number, string>();
    if (numbers.length && start && end) {
      const dates = calculateWarrantyVisitDates(start, end, wanted, asset.warranty_first_visit_date);
      numbers.forEach((n) => dateOf.set(n, dates[n - 1]));
      // An AC added in the middle of its warranty: spread what is left over the time that is left.
      if (!asset.warranty_first_visit_date && [...dateOf.values()].some((d) => d < today)) {
        const left = calculateWarrantyVisitDates(today, end, numbers.length);
        numbers.forEach((n, i) => dateOf.set(n, left[i]));
      }
    }
    const types =
      // An AC saved long ago can have a split that does not add up: its visits are still planned, only without a type.
      wanted > 0 && (asset.dry_warranty_visits ?? 0) + (asset.jet_warranty_visits ?? 0) + (asset.pumpdown_warranty_visits ?? 0) === wanted
        ? computePlannedServiceTypes(wanted, asset.dry_warranty_visits, asset.jet_warranty_visits, asset.pumpdown_warranty_visits)
        : [];

    const now = new Date().toISOString();
    const existing = new Map(mode === 'change' ? untouched.map((v) => [v.visit_number, v] as const) : []);
    let moved = 0;
    let removed = 0;

    for (const visit of existing.values()) {
      const date = dateOf.get(visit.visit_number);
      if (date) {
        const type = types[visit.visit_number - 1] ?? null;
        if (date === visit.scheduled_date && type === visit.planned_service_type) continue;
        // Checked again here, so a visit staff plan at this moment is left alone. updated_by stays empty: it means staff.
        const { error: moveError } = await db
          .from('service_schedules')
          .update({ scheduled_date: date, planned_service_type: type, status: statusFor(date, today), updated_at: now })
          .eq('id', visit.id)
          .is('technician_id', null)
          .is('updated_by', null);
        fail('Move warranty visit', moveError);
        moved++;
      } else {
        const { error: removeError } = await db
          .from('service_schedules')
          .update({
            status: 'CANCELLED',
            cancellation_reason: WARRANTY_CHANGED,
            cancelled_at: now,
            notes: 'Removed because the warranty details of the AC changed',
            cancelled_by: actorId,
            updated_at: now,
          })
          .eq('id', visit.id)
          .is('technician_id', null)
          .is('updated_by', null);
        fail('Remove warranty visit', removeError);
        removed++;
      }
    }

    const missing = numbers.filter((n) => !existing.has(n));
    let added = 0;
    if (missing.length) {
      const scheduleNumbers = await amcService.generateScheduleNumbers(missing.length);
      const { error: insertError } = await db.from('service_schedules').insert(
        missing.map((n, i) => ({
          schedule_number: scheduleNumbers[i],
          asset_id: asset.id,
          customer_id: asset.customer_sites?.customer_id ?? null,
          site_id: asset.site_id,
          scheduled_date: dateOf.get(n)!,
          visit_number: n,
          planned_service_type: types[n - 1] ?? null,
          status: statusFor(dateOf.get(n)!, today),
          is_system_generated: true,
          is_warranty: true,
          created_by: actorId,
        }))
      );
      // 23505: another save made the same visits a moment ago, so they are there.
      if (insertError && (insertError as { code?: string }).code !== '23505') fail('Add warranty visits', insertError);
      if (!insertError) added = missing.length;
    }

    if (added || moved || removed) {
      await logActivity({
        actorProfileId: actorId,
        action: 'WARRANTY_VISITS_PLANNED',
        entityType: 'ac_asset',
        entityId: assetId,
        details: { added, moved, removed },
      });
    }
    return { added, moved, removed };
  }

  /** For use after saving an AC: the AC is saved, so a problem here is logged and `planMissing` tries again later. */
  async syncQuietly(assetId: string, mode: 'fill' | 'change', actorId: string | null): Promise<void> {
    try {
      await this.sync(assetId, mode, actorId);
    } catch (error) {
      logger.error('Warranty visits could not be planned', { assetId, error: error instanceof Error ? error.message : 'unknown' });
    }
  }

  /** Makes the visits of every AC under warranty that has fewer than it should. */
  async planMissing(): Promise<number> {
    const db = getSupabaseClient();
    const today = getIstTodayIso();
    const PAGE = 50;
    let planned = 0;
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const { data, error } = await db
        .from('ac_assets')
        .select('id, total_warranty_services')
        .eq('is_active', true)
        .gt('total_warranty_services', 0)
        .not('warranty_start_date', 'is', null)
        .gte('warranty_end_date', today)
        .gt('id', after)
        .order('id', { ascending: true })
        .limit(PAGE);
      fail('Read ACs under warranty', error);
      const assets = (data ?? []) as Array<{ id: string; total_warranty_services: number }>;
      if (!assets.length) return planned;
      after = assets[assets.length - 1].id;

      const { data: visits, error: visitsError } = await db
        .from('service_schedules')
        .select('asset_id, visit_number, status, cancellation_reason')
        .eq('is_warranty', true)
        .in('asset_id', assets.map((a) => a.id));
      fail('Read warranty visits', visitsError);
      const have = new Map<string, Set<number>>();
      for (const v of (visits ?? []) as Array<{ asset_id: string; visit_number: number; status: string; cancellation_reason: string | null }>) {
        if (v.status === 'CANCELLED' && v.cancellation_reason === WARRANTY_CHANGED) continue;
        have.set(v.asset_id, (have.get(v.asset_id) ?? new Set()).add(v.visit_number));
      }
      for (const a of assets) {
        if ((have.get(a.id)?.size ?? 0) >= a.total_warranty_services) continue;
        await this.syncQuietly(a.id, 'fill', null);
        planned++;
      }
      if (assets.length < PAGE) return planned;
    }
  }

  async list(assetId: string): Promise<WarrantyVisit[]> {
    const { data, error } = await getSupabaseClient()
      .from('service_schedules')
      .select('id, schedule_number, visit_number, scheduled_date, planned_service_type, status, cancellation_reason, technicians(name)')
      .eq('asset_id', assetId)
      .eq('is_warranty', true)
      .order('visit_number', { ascending: true });
    fail('Read warranty visits', error);
    const today = getIstTodayIso();
    return ((data ?? []) as any[])
      .filter((v) => !(v.status === 'CANCELLED' && v.cancellation_reason === WARRANTY_CHANGED))
      .map((v) => ({
        id: v.id,
        scheduleNumber: v.schedule_number,
        visitNumber: v.visit_number,
        scheduledDate: v.scheduled_date,
        plannedServiceType: v.planned_service_type,
        status: OPEN.includes(v.status) ? statusFor(v.scheduled_date, today) : v.status,
        technicianName: v.technicians?.name ?? null,
      }));
  }
}

export const warrantyVisitsService = new WarrantyVisitsService();
