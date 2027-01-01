import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as supabaseLib from '../src/lib/supabase.js';
import { amcService } from '../src/services/amc.service.js';
import { WARRANTY_CHANGED, warrantyVisitsService } from '../src/services/warrantyVisits.service.js';
import { createFakeDb, type Row } from './helpers/portalFakeDb.js';

const AC = 'aaaaaaaa-0000-4000-8000-000000000001';
const asset = (extra: Row = {}): Row => ({
  id: AC,
  site_id: 'site-1',
  is_active: true,
  warranty_start_date: '2026-11-13',
  warranty_end_date: '2027-11-12',
  warranty_first_visit_date: null,
  total_warranty_services: 2,
  dry_warranty_visits: 2,
  jet_warranty_visits: 0,
  pumpdown_warranty_visits: 0,
  customer_sites: { customer_id: 'customer-1' },
  ...extra,
});

let db: Record<string, Row[]>;
function setup(assets: Row[], schedules: Row[] = []) {
  const fake = createFakeDb({ ac_assets: assets, service_schedules: schedules, activity_logs: [] });
  db = fake.db;
  const from = fake.client.from;
  // The fake has no `not`; the sweep only uses it to skip ACs without a start date.
  const client = {
    ...fake.client,
    from: (table: string) => {
      const q = from(table);
      q.not = (col: string) => (q.gt(col, ''), q);
      // Like the real table: a new visit gets a start time by itself.
      const insert = q.insert;
      q.insert = (rows: Row[]) => insert(Array.isArray(rows) ? rows.map((r) => ({ start_time: '09:00', ...r })) : rows);
      return q;
    },
  };
  vi.spyOn(supabaseLib, 'getSupabaseClient').mockReturnValue(client as never);
}
const live = () =>
  db.service_schedules
    .filter((v) => v.status !== 'CANCELLED')
    .sort((a, b) => a.visit_number - b.visit_number)
    .map((v) => [v.visit_number, v.scheduled_date, v.planned_service_type, v.status]);

describe('warranty visits', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-01T06:00:00Z') });
    let n = 0;
    vi.spyOn(amcService, 'generateScheduleNumbers').mockImplementation(async (count) => Array.from({ length: count }, () => `SCH-${++n}`));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('makes real visits for an AC that only had a number, once', async () => {
    setup([asset()]);
    expect(await warrantyVisitsService.planMissing()).toBe(1);
    expect(live()).toEqual([
      [1, '2027-03-13', 'DRY_SERVICE', 'SCHEDULED'],
      [2, '2027-07-13', 'DRY_SERVICE', 'SCHEDULED'],
    ]);
    expect(db.service_schedules[0]).toMatchObject({ is_warranty: true, asset_id: AC, customer_id: 'customer-1', site_id: 'site-1', schedule_number: 'SCH-1' });
    expect(await warrantyVisitsService.planMissing()).toBe(0);
    expect(db.service_schedules).toHaveLength(2);
  });

  it('follows the first visit date', async () => {
    setup([asset({ warranty_first_visit_date: '2027-01-20' })]);
    await warrantyVisitsService.sync(AC, 'change');
    expect(live().map((v) => v[1])).toEqual(['2027-01-20', '2027-07-20']);
  });

  it('spreads the visits over the time that is left when the even dates have passed', async () => {
    setup([asset({ warranty_start_date: '2026-02-01', warranty_end_date: '2027-01-31' })]);
    await warrantyVisitsService.sync(AC, 'change');
    for (const [, date] of live()) expect(date >= '2027-01-01' && date <= '2027-01-31').toBe(true);
    expect(live()).toHaveLength(2);
  });

  it('makes nothing when the warranty has ended, the AC is not active or there are no visits', async () => {
    setup([
      asset({ id: 'ended', warranty_start_date: '2025-01-01', warranty_end_date: '2025-12-31' }),
      asset({ id: 'inactive', is_active: false }),
      asset({ id: 'none', total_warranty_services: 0 }),
    ]);
    for (const id of ['ended', 'inactive', 'none']) await warrantyVisitsService.sync(id, 'change');
    expect(db.service_schedules).toHaveLength(0);
  });

  it('still plans the visits when the saved split does not add up, without a type', async () => {
    setup([asset({ dry_warranty_visits: 1 })]);
    await warrantyVisitsService.sync(AC, 'change');
    expect(live().map((v) => v[2])).toEqual([null, null]);
  });

  it('moves open visits after a change, but leaves one that staff have planned', async () => {
    setup([asset()]);
    await warrantyVisitsService.sync(AC, 'change');
    Object.assign(db.service_schedules[0], { technician_id: 'tech-1', updated_by: 'staff-1', start_time: '10:00', scheduled_date: '2027-03-20', status: 'ASSIGNED' });
    Object.assign(db.ac_assets[0], { total_warranty_services: 3, dry_warranty_visits: 2, jet_warranty_visits: 1 });
    await warrantyVisitsService.sync(AC, 'change');
    expect(live().map((v) => v.slice(0, 2))).toEqual([
      [1, '2027-03-20'],
      [2, '2027-05-13'],
      [3, '2027-08-13'],
    ]);
  });

  it('takes the visits away when the AC is removed and brings them back with it', async () => {
    setup([asset()]);
    await warrantyVisitsService.sync(AC, 'change');
    db.ac_assets[0].is_active = false;
    await warrantyVisitsService.sync(AC, 'change');
    expect(live()).toEqual([]);
    expect(db.service_schedules.every((v) => v.cancellation_reason === WARRANTY_CHANGED)).toBe(true);
    db.ac_assets[0].is_active = true;
    await warrantyVisitsService.sync(AC, 'change');
    expect(live().map((v) => v[1])).toEqual(['2027-03-13', '2027-07-13']);
  });

  it('does not bring back a visit that staff cancelled', async () => {
    setup([asset()]);
    await warrantyVisitsService.sync(AC, 'change');
    Object.assign(db.service_schedules[1], { status: 'CANCELLED', cancellation_reason: 'Customer is away' });
    await warrantyVisitsService.planMissing();
    await warrantyVisitsService.sync(AC, 'change');
    expect(live().map((v) => v[0])).toEqual([1]);
  });

  it('lists the visits of one AC, with a late one shown as OVERDUE', async () => {
    setup([asset()]);
    await warrantyVisitsService.sync(AC, 'change');
    vi.setSystemTime(new Date('2027-03-14T06:00:00Z'));
    expect((await warrantyVisitsService.list(AC)).map((v) => [v.visitNumber, v.scheduledDate, v.status])).toEqual([
      [1, '2027-03-13', 'OVERDUE'],
      [2, '2027-07-13', 'SCHEDULED'],
    ]);
  });
});
