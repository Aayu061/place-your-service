import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serviceReportService } from '../src/services/serviceReport.service.js';
import { logger } from '../src/utils/logger.js';

// The stock of a visit report, against the real database function (its text comes from the migration that is live).
const MIGRATION = new URL('../../supabase/migrations/20261105153000_operational_v1_ledgers_and_delivery.sql', import.meta.url);
const migration = readFileSync(MIGRATION, 'utf8').replace(/\r\n/g, '\n');
const start = migration.indexOf('CREATE OR REPLACE FUNCTION public.record_inventory_transaction(');
const STOCK_FUNCTION = migration.slice(start, migration.indexOf('\n$$;', start) + 4);

const CAP = '00000000-0000-4000-8000-000000000001';
const GAS = '00000000-0000-4000-8000-000000000002';
const REPORT = '00000000-0000-4000-8000-0000000000a1';
const REPORT_2 = '00000000-0000-4000-8000-0000000000a2';
const ADMIN = '00000000-0000-4000-8000-0000000000f1';

const SETUP = `
  CREATE TABLE public.parts (id uuid PRIMARY KEY, part_code text, name text, category text,
    current_stock integer NOT NULL CHECK (current_stock >= 0), unit_price numeric(10,2) NOT NULL,
    is_active boolean NOT NULL DEFAULT true, updated_at timestamptz);
  CREATE TABLE public.service_reports (id uuid PRIMARY KEY, status text NOT NULL);
  CREATE TABLE public.staff (profile_id uuid, role text, is_active boolean);
  CREATE TABLE public.inventory_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), part_id uuid,
    transaction_type text, quantity integer NOT NULL, reference_type text, reference_id uuid, reason text NOT NULL,
    recorded_by uuid NOT NULL, created_at timestamptz DEFAULT clock_timestamp());
  CREATE TABLE public.service_parts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), service_report_id uuid, part_id uuid,
    quantity integer CHECK (quantity > 0), unit_price numeric(10,2), total_price numeric(10,2));
  CREATE TABLE public.activity_logs (actor_profile_id uuid, action text, entity_type text, entity_id uuid, details jsonb);
  ${STOCK_FUNCTION}
  INSERT INTO public.parts (id, part_code, name, category, current_stock, unit_price) VALUES
    ('${CAP}', 'PART-CAP', 'Run Capacitor 35 MFD', 'ELECTRICAL', 10, 250),
    ('${GAS}', 'PART-R32', 'Refrigerant R32 Gas (kg)', 'REFRIGERANT', 50, 900);
  INSERT INTO public.service_reports VALUES ('${REPORT}', 'SUBMITTED'), ('${REPORT_2}', 'SUBMITTED');
  INSERT INTO public.staff VALUES ('${ADMIN}', 'ADMIN', true);
`;

let pg: PGlite;
let onRead: (() => Promise<void>) | null = null;

/** The few supabase-js calls the code makes, answered by the database. */
const client = {
  from(table: string) {
    const where: string[] = [];
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'order', 'limit']) q[m] = () => q;
    q.eq = (c: string, v: unknown) => (where.push(`${c} = '${v}'`), q);
    q.ilike = (c: string, v: string) => (where.push(`${c} ILIKE '${v}'`), q);
    q.or = (expr: string) => (where.push(`name ILIKE '%${expr.match(/name\.ilike\.%(.*)%$/)![1]}%'`), q);
    q.maybeSingle = async () => {
      const { rows } = await pg.query(`SELECT * FROM public.${table} WHERE ${where.join(' AND ')} LIMIT 1`);
      if (table === 'parts') await onRead?.();
      return { data: rows[0] ?? null, error: null };
    };
    return q;
  },
  async rpc(name: string, a: Record<string, unknown>) {
    const keys = Object.keys(a);
    try {
      const args = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
      const { rows } = await pg.query(`SELECT public.${name}(${args}) AS r`, keys.map((k) => a[k]));
      return { data: (rows[0] as { r: unknown }).r, error: null };
    } catch (e) {
      return { data: null, error: { code: (e as { code?: string }).code, message: (e as Error).message } };
    }
  },
};

const save = (payload: unknown, reportId = REPORT, actor: string | null = ADMIN) =>
  (serviceReportService as unknown as { deductInventoryForReport: (...a: unknown[]) => Promise<void> })
    .deductInventoryForReport(client, reportId, 'REP-2026-0001', payload, actor);
const part = (itemName: string, quantity: number) => ({ items: [{ itemName, quantity }], assets: [] });
const gas = (kg: number) => ({ items: [], assets: [{ refrigerantAdded: true, refrigerantType: 'R32', refrigerantQtyKg: kg }] });
const stock = async (id: string) =>
  (await pg.query<{ s: number }>('SELECT current_stock AS s FROM public.parts WHERE id = $1', [id])).rows[0].s;
const history = async () =>
  (await pg.query('SELECT transaction_type AS type, quantity, reason, reference_id FROM public.inventory_transactions ORDER BY created_at')).rows;
const used = async () =>
  (await pg.query('SELECT service_report_id AS report, quantity, total_price::float AS total FROM public.service_parts')).rows;

beforeEach(async () => {
  vi.restoreAllMocks();
  onRead = null;
  pg = new PGlite();
  await pg.exec(SETUP);
});
afterEach(() => pg.close());

describe('stock of a visit report', () => {
  it('lowers the stock and writes the history and the part of the report together', async () => {
    await save(part('Run Capacitor 35 MFD', 2));
    expect(await stock(CAP)).toBe(8);
    expect(await history()).toEqual([
      { type: 'SERVICE_USAGE', quantity: -2, reason: 'Used during visit REP-2026-0001', reference_id: REPORT },
    ]);
    expect(await used()).toEqual([{ report: REPORT, quantity: 2, total: 500 }]);
  });

  it('two reports that both read the stock first are both counted', async () => {
    // Neither goes on before both have read "10 in stock": the moment in which one change used to get lost.
    let readers = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => { release = r; });
    onRead = async () => {
      if (++readers === 2) release();
      await both;
    };
    await Promise.all([save(part('Run Capacitor', 3)), save(part('Run Capacitor', 4), REPORT_2)]);
    expect(await stock(CAP)).toBe(3);
    expect(await used()).toHaveLength(2);
  });

  it('too little in stock: takes what is there, never below 0, and the history says so', async () => {
    await save(part('Run Capacitor', 12));
    expect(await stock(CAP)).toBe(0);
    expect(await history()).toMatchObject([
      { quantity: -10, reason: 'Used during visit REP-2026-0001 (12 used, only 10 in stock)' },
    ]);
  });

  it('nothing in stock: nothing is written, one warning, the report goes on', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await pg.exec('UPDATE public.parts SET current_stock = 0');
    await save(part('Run Capacitor', 1));
    expect(await history()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('0.4 kg of gas lowers the stock by a whole kg, and is not listed as a part of the report', async () => {
    await save(gas(0.4));
    expect(await stock(GAS)).toBe(49);
    expect(await history()).toMatchObject([
      { type: 'ADJUSTMENT', quantity: -1, reason: '0.4kg R32 gas charged during visit REP-2026-0001', reference_id: REPORT },
    ]);
    expect(await used()).toEqual([]);
  });

  it('a technician without a staff account: recorded under the first admin', async () => {
    await save(part('Run Capacitor', 1), REPORT, null);
    expect((await pg.query('SELECT recorded_by FROM public.inventory_transactions')).rows).toEqual([{ recorded_by: ADMIN }]);
  });

  it('any other refusal by the database is not repeated and does not stop the report', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await pg.exec('UPDATE public.parts SET is_active = false');
    await save(part('Run Capacitor', 1));
    expect(await stock(CAP)).toBe(10);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
