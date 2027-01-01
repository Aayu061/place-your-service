import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// 20270101000000_visits_from_included_count.sql and its undo, on a local PGlite database (no remote database).
const SQL = path.join(__dirname, '..', '..', 'supabase');
const read = (...p: string[]) => fs.readFileSync(path.join(SQL, ...p), 'utf8');
const MIGRATION = read('migrations', '20270101000000_visits_from_included_count.sql');
const ROLLBACK = read('rollback', '20270101_visits_from_included_count_rollback.sql');

const BASE = `
CREATE TABLE public.ac_assets (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE public.amc_contracts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), start_date date NOT NULL, end_date date NOT NULL,
  frequency text NOT NULL, total_visits integer NOT NULL CHECK (total_visits > 0), notes text,
  dry_service_visits integer, jet_service_visits integer, pumpdown_service_visits integer);
CREATE TABLE public.service_schedules (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), amc_id uuid, asset_id uuid,
  visit_number integer, status text NOT NULL DEFAULT 'SCHEDULED');
${read('migrations', '20261105150632_amc_cadence_invariants.sql')}
`;
const FOLLOW_UP_BASE = `
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
ALTER TABLE service_schedules ADD schedule_number text, ADD service_request_id uuid, ADD pm_obligation_id uuid, ADD customer_id uuid,
  ADD site_id uuid, ADD scheduled_date date, ADD start_time text, ADD end_time text, ADD duration_minutes integer, ADD technician_id uuid,
  ADD rescheduled_from_id uuid, ADD planned_service_type text, ADD is_system_generated boolean, ADD notes text, ADD created_by uuid, ADD updated_by uuid;
CREATE TABLE service_reports (id uuid PRIMARY KEY, resolution_status text, customer_id uuid, site_id uuid, follow_up_schedule_id uuid,
  service_request_id uuid, report_number text, updated_by uuid, updated_at timestamptz);
CREATE TABLE service_report_items (id uuid PRIMARY KEY, report_id uuid, asset_id uuid, is_revisit_required boolean, is_resolved boolean);
CREATE TABLE service_report_assets (report_id uuid, asset_id uuid, asset_outcome text);
CREATE TABLE service_report_follow_up_scopes (follow_up_schedule_id uuid, source_report_id uuid, source_item_id uuid, asset_id uuid, created_by uuid);
CREATE TABLE service_assignments (service_schedule_id uuid, service_request_id uuid, technician_id uuid, assigned_by uuid, assigned_at timestamptz,
  scheduled_start_time timestamptz, scheduled_end_time timestamptz, status text);
CREATE TABLE service_requests (id uuid, status text, notes text, updated_by uuid, updated_at timestamptz);
CREATE TABLE activity_logs (actor_profile_id uuid, action text, entity_type text, entity_id uuid, details jsonb);
INSERT INTO service_reports VALUES ('A', 'AWAITING_PARTS', 'A', 'A', NULL, NULL, 'R1');
INSERT INTO service_report_items VALUES ('A', 'A', 'A', true, false);
INSERT INTO service_report_assets VALUES ('A', 'A', 'PENDING_PARTS');
`;
const A = '11111111-1111-4111-8111-111111111111';

describe('visits from the included number: migration', () => {
  let db: PGlite;
  const contract = (frequency: string, visits: number, dry: number, first: string | null = null) =>
    db.query(
      `INSERT INTO amc_contracts (start_date, end_date, frequency, total_visits, dry_service_visits${first ? ', first_visit_date' : ''})
       VALUES ('2027-01-01', '2027-12-31', $1, $2, $3${first ? `, '${first}'` : ''}) RETURNING id`,
      [frequency, visits, dry]
    );
  const visit = (n: number | null, status = 'SCHEDULED', amc: string | null = null) =>
    db.query(`INSERT INTO service_schedules (asset_id, visit_number, status, amc_id, is_warranty) VALUES ($1, $2, $3, $4, true)`, [A, n, status, amc]);

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(BASE);
    await db.exec(FOLLOW_UP_BASE.replaceAll("'A'", `'${A}'`));
  }, 60_000);
  afterAll(() => db.close());

  it('the old rule refused a contract with a visit every 2 or 4 months', async () => {
    await contract('QUARTERLY', 4, 4);
    await expect(contract('BI_MONTHLY', 6, 6)).rejects.toThrow();
    await expect(contract('FOUR_MONTHLY', 3, 3)).rejects.toThrow();
  });

  it('runs twice and keeps the contracts that are there', async () => {
    await db.exec(MIGRATION);
    await db.exec(MIGRATION);
    expect((await db.query(`SELECT 1 FROM amc_contracts`)).rows).toHaveLength(1);
  });

  it('accepts any number of visits that adds up', async () => {
    await contract('BI_MONTHLY', 6, 6);
    await contract('FOUR_MONTHLY', 3, 3);
    await contract('CUSTOM', 5, 5, '2027-02-10');
    await contract('ON_DEMAND', 1, 1);
  });

  it('refuses a wrong sum, a first visit outside the contract and more visits than days', async () => {
    await expect(contract('QUARTERLY', 4, 3)).rejects.toThrow('must match included visits');
    await expect(contract('QUARTERLY', 4, 4, '2028-01-01')).rejects.toThrow('inside the contract');
    await expect(contract('CUSTOM', 30, 30, '2027-12-20')).rejects.toThrow('More visits');
    await expect(db.query(`UPDATE amc_contracts SET total_visits = 9 WHERE frequency = 'CUSTOM'`)).rejects.toThrow('must match');
    await db.query(`UPDATE amc_contracts SET notes = 'x'`);
  });

  it('plans a warranty visit only once, and again after it was cancelled', async () => {
    await visit(1);
    await expect(visit(1)).rejects.toThrow('uq_warranty_visit_per_asset');
    await db.query(`UPDATE service_schedules SET status = 'CANCELLED' WHERE is_warranty`);
    await visit(1);
    await expect(visit(null)).rejects.toThrow('chk_schedule_warranty_visit');
    await expect(visit(2, 'SCHEDULED', A)).rejects.toThrow('chk_schedule_warranty_visit');
  });

  it('books a follow-up visit with a technician, at the chosen times', async () => {
    const visitRow = { schedule_number: 'S1', customer_id: A, site_id: A, asset_id: A, technician_id: A, scheduled_date: '2027-01-05',
      start_time: '18:00', end_time: '18:45', status: 'ASSIGNED', is_warranty: false };
    await db.query('BEGIN');
    await db.query(`SELECT create_service_report_follow_up($1, $2, $3, $1)`, [A, JSON.stringify(visitRow), [A]]);
    const { rows } = await db.query(`SELECT to_char(scheduled_start_time AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') s,
      to_char(scheduled_end_time AT TIME ZONE 'UTC', 'HH24:MI') e FROM service_assignments`);
    await db.query('ROLLBACK');
    expect(rows).toEqual([{ s: '2027-01-05 18:00', e: '18:45' }]);
  });

  it('the undo stops while it would lose something, then brings the old rule back', async () => {
    await expect(db.exec(ROLLBACK)).rejects.toThrow('Warranty visits exist');
    await db.exec('ROLLBACK');
    await db.query(`DELETE FROM service_schedules`);
    await expect(db.exec(ROLLBACK)).rejects.toThrow('old rule refuses');
    await db.exec('ROLLBACK');
    await db.query(`DELETE FROM amc_contracts WHERE frequency NOT IN ('MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'YEARLY')`);
    await db.exec(ROLLBACK);
    await expect(contract('QUARTERLY', 3, 3)).rejects.toThrow('must match cadence dates');
    await contract('QUARTERLY', 4, 4);
  });
});
