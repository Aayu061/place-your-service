import { PGlite } from '@electric-sql/pglite';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';

// S14 R2.4 Task 1: the seller_messages migration (messages written by triggers, change requests, customer removal columns) and
// its rollback, run on a local PGlite database (no remote database). R2.1 and R2.2 are applied first, as on live.
// supabase/tests/seller_messages.staging.sql repeats the main checks on staging.
const ROOT = path.join(__dirname, '..', '..');
const MIG = (name: string) => path.join(ROOT, 'supabase', 'migrations', name);
const PRODUCTS = MIG('20261115180000_ess_tables_and_speed_indexes.sql');
const STOREFRONT = MIG('20261119010000_ess_storefront_foundations.sql');
const R1 = MIG('20261210000000_marketplace_r1.sql');
const LEGAL = MIG('20261215000000_listing_legal_details.sql');
const R21 = MIG('20261218000000_seller_users.sql');
const R22 = MIG('20261219000000_seller_listings.sql');
const MIGRATION = MIG('20261220000000_seller_messages.sql');
const ROLLBACK = path.join(ROOT, 'supabase', 'rollback', '20261220_seller_messages_rollback.sql');
const STAGING_TEST = path.join(ROOT, 'supabase', 'tests', 'seller_messages.staging.sql');
const read = (f: string) => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n'); // the checkout may use CRLF
/** The SQL without -- comment lines. */
const code = (sql: string) => sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
/** The part of a migration from `from` up to (not including) `to`, so the fixture uses the real SQL. */
function slice(file: string, from: string, to: string): string {
  const sql = read(file);
  const a = sql.indexOf(from);
  const b = sql.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`${path.basename(file)}: "${from}" .. "${to}" not found`);
  return sql.slice(a, b);
}

const lib = createRequire(__filename)(path.join(ROOT, 'server', 'scripts', 'staging-sql-test-lib.cjs'));

// A live-like database before R2.1: the tables R2.1 to R2.4 touch. Sellers, enquiry lines, products, revisions and their
// functions are the real SQL; web_intakes has only the columns used here.
const BASE = `
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO service_role;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
CREATE TABLE auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now());
CREATE SCHEMA supabase_migrations;
CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);
INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ('20261217000000', 'close_legacy_api_access');
CREATE TABLE public.profiles (id uuid PRIMARY KEY, full_name text, email text);
CREATE TABLE public.staff (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), profile_id uuid REFERENCES public.profiles(id), role text,
  is_active boolean NOT NULL DEFAULT true);
CREATE TABLE public.app_role_grants (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), profile_id uuid NOT NULL REFERENCES public.profiles(id),
  role text NOT NULL, granted_by uuid, granted_at timestamptz NOT NULL DEFAULT now(), revoked_by uuid, revoked_at timestamptz);
CREATE TABLE public.activity_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_profile_id uuid, action text NOT NULL,
  entity_type text NOT NULL, entity_id uuid, details jsonb DEFAULT '{}', ip_address text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.integration_clients (client_code text PRIMARY KEY, scopes text[] NOT NULL DEFAULT '{}');
INSERT INTO public.integration_clients VALUES ('ESS_WEB', ARRAY['catalog:read', 'admin:access', 'portal:access']);
CREATE TABLE public.service_catalog_items (code text PRIMARY KEY);
CREATE SEQUENCE public.intake_no;
CREATE TABLE public.web_intakes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intake_number text NOT NULL UNIQUE DEFAULT 'WEB-' || nextval('public.intake_no'), kind text NOT NULL,
  contact_name text NOT NULL, contact_phone text NOT NULL, consent_privacy boolean NOT NULL, message text);
${slice(STOREFRONT, 'CREATE TABLE IF NOT EXISTS public.sellers (', 'INSERT INTO public.sellers')}
${slice(PRODUCTS, 'CREATE TABLE IF NOT EXISTS public.ess_products (', 'CREATE INDEX')}
${slice(STOREFRONT, 'ALTER TABLE public.ess_products ADD COLUMN IF NOT EXISTS seller_id', 'UPDATE public.ess_products')}
${slice(STOREFRONT, 'CREATE OR REPLACE FUNCTION public.ess_products_default_seller()', '-- 4. Basket lines')}
${slice(STOREFRONT, 'CREATE TABLE IF NOT EXISTS public.web_intake_items (', '-- When a basket is rejected')}
${slice(R1, 'ALTER TABLE public.sellers ADD COLUMN IF NOT EXISTS agreement_accepted_on', '-- 1c.')}
${slice(R1, 'CREATE OR REPLACE FUNCTION public.sellers_guard()', '-- sellers, web_intake_items and')}
${slice(R1, 'CREATE TABLE IF NOT EXISTS public.ess_product_revisions (', '-- ============================================================================\n-- 3. Approve or reject')}
${slice(R1, 'CREATE OR REPLACE FUNCTION public.reject_ess_product_revision(', 'REVOKE EXECUTE ON FUNCTION public.approve_ess')}
GRANT EXECUTE ON FUNCTION public.reject_ess_product_revision(uuid, uuid, text, timestamptz) TO service_role;
${read(LEGAL)}
-- People 0 (ESS staff) and 1 (seller owner). Sellers: ESS (first party), A and B (ACTIVE), N (PENDING_REVIEW).
INSERT INTO auth.users SELECT ('24000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid, 'p' || n || '@example.invalid' FROM generate_series(0, 1) n;
INSERT INTO public.profiles SELECT ('24000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid, 'P ' || n, 'p' || n || '@example.invalid' FROM generate_series(0, 1) n;
INSERT INTO public.sellers (id, seller_code, legal_name, status, is_first_party, phone, updated_at) VALUES
  ('24000000-0000-0000-5e11-000000000000', 'ESS', 'ESS', 'ACTIVE', true, NULL, '2026-12-01 10:00:00.123456+00'),
  ('24000000-0000-0000-5e11-000000000001', 'R24A', 'Seller A', 'ACTIVE', false, '9000000001', '2026-12-01 10:00:00.123456+00'),
  ('24000000-0000-0000-5e11-000000000002', 'R24B', 'Seller B', 'ACTIVE', false, NULL, '2026-12-01 10:00:00.123456+00'),
  ('24000000-0000-0000-5e11-000000000003', 'R24N', 'Seller N', 'PENDING_REVIEW', false, NULL, '2026-12-01 10:00:00.123456+00');`;

const STAFF = '24000000-0000-0000-0000-000000000000';
const OWNER = '24000000-0000-0000-0000-000000000001';
const ESS = '24000000-0000-0000-5e11-000000000000';
const A = '24000000-0000-0000-5e11-000000000001';
const B = '24000000-0000-0000-5e11-000000000002';
const N = '24000000-0000-0000-5e11-000000000003';
const R = (n: number) => `24000000-0000-0000-4e40-${String(n).padStart(12, '0')}`;
const I = (n: number) => `24000000-0000-0000-1417-${String(n).padStart(12, '0')}`;
const C = (n: number) => `24000000-0000-0000-c4a9-${String(n).padStart(12, '0')}`;

// A schema fingerprint: columns, relations with grants and RLS, column grants, indexes, functions, triggers, constraints, history.
const STATE = `SELECT md5(string_agg(line, E'\\n' ORDER BY line)) s FROM (
  SELECT 'col ' || table_schema || '.' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '') AS line
    FROM information_schema.columns WHERE table_schema IN ('public', 'auth')
  UNION ALL SELECT 'rel ' || n.nspname || '.' || c.relname || ' ' || c.relkind::text || ' ' || c.relrowsecurity::text || ' ' || coalesce(c.relacl::text, '') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'auth')
  UNION ALL SELECT 'acl ' || attrelid::regclass::text || '.' || attname || ' ' || attacl::text FROM pg_attribute WHERE attacl IS NOT NULL AND NOT attisdropped AND attrelid::regclass::text NOT LIKE 'pg\\_%'
  UNION ALL SELECT 'idx ' || indexdef FROM pg_indexes WHERE schemaname IN ('public', 'auth')
  UNION ALL SELECT 'fn ' || p.oid::regprocedure::text || ' ' || coalesce(p.proacl::text, '') || ' ' || pg_get_userbyid(p.proowner) || ' ' || pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'
  UNION ALL SELECT 'trg ' || t.tgrelid::regclass::text || ' ' || pg_get_triggerdef(t.oid) FROM pg_trigger t WHERE NOT t.tgisinternal
  UNION ALL SELECT 'con ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace, 'auth'::regnamespace)
  UNION ALL SELECT 'hist ' || version FROM supabase_migrations.schema_migrations) z`;

type Row = Record<string, unknown>;
interface Ran { error: string | null; code: string | null; rows: Row[] }
/** Runs sql; on error rolls back an open transaction and returns the message and SQLSTATE. */
async function run(db: PGlite, sql: string): Promise<Ran> {
  try {
    const r = await db.exec(sql);
    return { error: null, code: null, rows: (r[r.length - 1]?.rows ?? []) as Row[] };
  } catch (e) {
    await db.exec('ROLLBACK').catch(() => {});
    return { error: (e as Error).message, code: (e as { code?: string }).code ?? null, rows: [] };
  }
}
/** As the API runs it: one transaction as service_role. */
const api = (db: PGlite, sql: string) => run(db, `BEGIN; SET LOCAL ROLE service_role;\n${sql};\nCOMMIT;`);
const ok = async (p: Promise<Ran>) => { const r = await p; expect(r.error).toBeNull(); return r; };
const withHistory = (file: string, version: string, name: string) => `BEGIN;\n${read(file)}\n;INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('${version}', '${name}') ON CONFLICT (version) DO NOTHING;\nCOMMIT;`;
const applyMigration = (db: PGlite) => run(db, withHistory(MIGRATION, '20261220000000', 'seller_messages'));
const applyRollback = (db: PGlite) => run(db, read(ROLLBACK));
const state = async (db: PGlite) => ((await db.query<{ s: string }>(STATE)).rows[0]).s;
const rowsOf = async (db: PGlite, sql: string) => (await db.query<Row>(sql)).rows;

/** A database with R2.1 and (unless told not to) R2.2 applied. */
async function baseDb(r22 = true, base = BASE): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(base);
  await db.exec(withHistory(R21, '20261218000000', 'seller_users'));
  if (r22) await db.exec(withHistory(R22, '20261219000000', 'seller_listings'));
  return db;
}

describe('seller_messages migration (PGlite)', () => {
  let db: PGlite;
  beforeEach(async () => { db = await baseDb(); await ok(applyMigration(db)); }, 60_000);
  afterEach(async () => { await db.close(); });

  const messages = () => rowsOf(db, `SELECT seller_id, kind, entity_id, subject, note, source_key FROM public.seller_notifications ORDER BY source_key`);
  const count = async () => (await rowsOf(db, 'SELECT count(*)::int AS n FROM public.seller_notifications'))[0].n;
  const revision = (n: number, product: string, kind: 'NEW' | 'CHANGE', payload: object, seller = A) => ok(run(db,
    `INSERT INTO public.ess_product_revisions (id, product_id, seller_id, kind, payload, status, base_updated_at, author_kind, created_by)
     VALUES ('${R(n)}', '${product}', '${seller}', '${kind}', '${JSON.stringify(payload)}', 'SUBMITTED',
             (SELECT updated_at FROM public.ess_products WHERE id = '${product}'), 'SELLER', '${OWNER}')`));
  const seen = (n: number) => `(SELECT updated_at FROM public.ess_product_revisions WHERE id = '${R(n)}')`;
  const approveSql = (n: number) => `SELECT public.approve_ess_product_revision('${R(n)}', '${STAFF}', ${seen(n)})`;
  const approve = (n: number) => api(db, approveSql(n));
  const reject = (n: number, reason: string) => api(db, `SELECT public.reject_ess_product_revision('${R(n)}', '${STAFF}', '${reason}', ${seen(n)})`);
  const status = (seller: string, to: string, reason = 'INTERNAL: owes money') =>
    api(db, `UPDATE public.sellers SET status = '${to}', status_reason = '${reason}' WHERE id = '${seller}'`);
  const request = (n: number, seller = A) => api(db, `INSERT INTO public.seller_change_requests (id, seller_id, requested_by, payload, base)
    VALUES ('${C(n)}', '${seller}', '${OWNER}', '{"phone": "9000000002"}', '{"phone": "9000000001"}')`);
  const sellerRow = async (id = A) => (await rowsOf(db, `SELECT s::text AS v FROM public.sellers s WHERE id = '${id}'`))[0].v;
  const requestRow = async (n: number) => (await rowsOf(db, `SELECT status, reviewed_by, reviewed_at IS NOT NULL AS decided, reason FROM public.seller_change_requests WHERE id = '${C(n)}'`))[0];
  const PENDING = { status: 'PENDING', reviewed_by: null, decided: false, reason: null };
  const APPLIED = { status: 'APPLIED', reviewed_by: STAFF, decided: true, reason: null };
  const updatedAt = (id = A) => `(SELECT updated_at FROM public.sellers WHERE id = '${id}')`;
  const applyRequest = (n: number, updates: object | null, at = updatedAt(), actor: string | null = STAFF) =>
    api(db, `SELECT public.apply_seller_change_request('${C(n)}', ${actor ? `'${actor}'` : 'NULL'}, ${at}, ${updates === null ? 'NULL' : `'${JSON.stringify(updates)}'`})`);

  it('applies twice without error; refuses when 20261219000000 is missing', async () => {
    await ok(request(1));
    await ok(status(A, 'SUSPENDED'));
    const once = await state(db);
    const data = await messages();
    await ok(applyMigration(db));
    expect(await state(db)).toBe(once);
    expect(await messages()).toEqual(data);
    expect(await requestRow(1)).toEqual(PENDING);

    const old = await baseDb(false);
    try {
      const before = await state(old);
      expect((await applyMigration(old)).error).toMatch(/^SELLER_MESSAGES_GUARD: 20261219000000_seller_listings\.sql is not applied/);
      expect(await state(old)).toBe(before);
    } finally {
      await old.close();
    }
  }, 60_000);

  it('approve and reject through the real functions write one message each, with the product name and the reason', async () => {
    await revision(1, 'new-1', 'NEW', { name: 'Cool AC 1.5T', price: 40000 });
    await revision(2, 'new-2', 'NEW', { name: 'Other AC', price: 40000 });
    await ok(approve(1));
    await ok(reject(2, '  The photo is not clear  '));
    expect(await messages()).toEqual([
      { seller_id: A, kind: 'LISTING_APPROVED', entity_id: R(1), subject: 'Cool AC 1.5T', note: null, source_key: `listing:${R(1)}` },
      { seller_id: A, kind: 'LISTING_REJECTED', entity_id: R(2), subject: 'Other AC', note: 'The photo is not clear', source_key: `listing:${R(2)}` },
    ]);
    expect(await rowsOf(db, 'SELECT count(*)::int AS n FROM public.seller_notifications WHERE read_at IS NULL AND read_by IS NULL AND created_at IS NOT NULL')).toEqual([{ n: 2 }]);
  }, 60_000);

  it('a CHANGE without a name in its payload uses the live product name', async () => {
    await db.exec(`INSERT INTO public.ess_products (id, name, seller_id, price) VALUES ('live-1', 'Live name', '${A}', 40000), ('live-2', 'Live name 2', '${A}', 40000)`);
    await revision(1, 'live-1', 'CHANGE', { price: 39000 });
    await ok(approve(1));
    await revision(2, 'live-2', 'CHANGE', { name: '   ', price: 39000 });
    await ok(reject(2, 'No name'));
    // No name anywhere (the product is gone): the product id.
    await revision(3, 'gone-1', 'CHANGE', { price: 1 });
    await ok(reject(3, 'Gone'));
    expect((await messages()).map((m) => m.subject)).toEqual(['Live name', 'Live name 2', 'gone-1']);
  }, 60_000);

  it('a product that has moved to another seller: the message holds the product id, not the other seller\'s product name', async () => {
    await db.exec(`INSERT INTO public.ess_products (id, name, seller_id, price) VALUES ('moved-1', 'Name of B', '${B}', 40000)`);
    await revision(1, 'moved-1', 'CHANGE', { price: 39000 });
    await ok(reject(1, 'Not your product'));
    expect((await messages()).map((m) => [m.seller_id, m.subject])).toEqual([[A, 'moved-1']]);
  }, 60_000);

  it('a 2,000 character name and a 500 character reason: the action succeeds, the subject is cut to 200', async () => {
    const name = 'é'.repeat(2000);
    await revision(1, 'long-1', 'NEW', { name, price: 40000 });
    await revision(2, 'long-2', 'NEW', { name, price: 40000 });
    await ok(approve(1));
    await ok(reject(2, 'r'.repeat(500)));
    const m = await messages();
    expect(m.map((x) => x.subject)).toEqual(['é'.repeat(200), 'é'.repeat(200)]);
    expect(m[1].note).toBe('r'.repeat(500));
    // A very long enquiry number does not stop the hand-over either.
    await db.exec(`INSERT INTO public.web_intakes (id, intake_number, kind, contact_name, contact_phone, consent_privacy) VALUES ('${I(1)}', repeat('9', 600), 'BASKET', 'C', '9999999999', true);
      INSERT INTO public.web_intake_items (intake_id, line_no, item_type, seller_id, item_name) VALUES ('${I(1)}', 1, 'PRODUCT', '${A}', 'x');`);
    await ok(api(db, `UPDATE public.web_intake_items SET seller_notified_at = now() WHERE intake_id = '${I(1)}'`));
    expect(await rowsOf(db, `SELECT length(subject) AS n FROM public.seller_notifications WHERE kind = 'ENQUIRY_ASSIGNED'`)).toEqual([{ n: 200 }]);
  }, 60_000);

  it('two lines of one seller in one enquiry -> one ENQUIRY_ASSIGNED; two sellers -> one each; subject is the enquiry number only', async () => {
    await db.exec(`INSERT INTO public.web_intakes (id, intake_number, kind, contact_name, contact_phone, consent_privacy, message) VALUES ('${I(1)}', 'WEB-77', 'BASKET', 'Secret Customer', '9999999999', true, 'secret text');
      INSERT INTO public.web_intake_items (intake_id, line_no, item_type, seller_id, item_name, notes) VALUES
        ('${I(1)}', 1, 'PRODUCT', '${A}', 'AC 1', 'secret note'), ('${I(1)}', 2, 'PRODUCT', '${A}', 'AC 2', NULL), ('${I(1)}', 3, 'PRODUCT', '${B}', 'AC 3', NULL),
        ('${I(1)}', 4, 'PRODUCT', '${ESS}', 'AC 4', NULL), ('${I(1)}', 5, 'SERVICE', NULL, 'Service', NULL), ('${I(1)}', 6, 'PRODUCT', '${A}', 'AC 6', NULL);`);
    expect(await count()).toBe(0);
    const send = (where: string, at = 'now()') => ok(api(db, `UPDATE public.web_intake_items SET seller_notified_at = ${at} WHERE intake_id = '${I(1)}' AND ${where}`));
    await send(`line_no IN (1, 2, 3)`);
    await send('line_no = 6');                                  // a later line of the same seller
    await send('line_no IN (4, 5)');                            // ESS's own line, and a line of no seller
    await send('line_no = 1', `now() + interval '1 minute'`);   // already sent
    await ok(api(db, `UPDATE public.web_intake_items SET line_status = 'QUOTE_PENDING' WHERE intake_id = '${I(1)}'`));
    expect(await messages()).toEqual([
      { seller_id: A, kind: 'ENQUIRY_ASSIGNED', entity_id: I(1), subject: 'WEB-77', note: null, source_key: `enquiry:${I(1)}:${A}` },
      { seller_id: B, kind: 'ENQUIRY_ASSIGNED', entity_id: I(1), subject: 'WEB-77', note: null, source_key: `enquiry:${I(1)}:${B}` },
    ]);
  }, 60_000);

  it('suspend, reactivate, suspend in plain SQL -> three messages; the internal status_reason is in none', async () => {
    for (const to of ['SUSPENDED', 'ACTIVE', 'SUSPENDED']) await ok(status(A, to));
    const m = await rowsOf(db, `SELECT seller_id, kind, subject, note, source_key, n::text AS whole FROM public.seller_notifications n ORDER BY created_at`);
    expect(m.map((x) => x.kind)).toEqual(['SELLER_SUSPENDED', 'SELLER_REACTIVATED', 'SELLER_SUSPENDED']);
    for (const x of m) {
      expect(x).toMatchObject({ seller_id: A, subject: null, note: null });
      expect(x.source_key).toMatch(new RegExp(`^status:${A}:[0-9a-f-]{36}$`));
      expect(x.whole).not.toContain('owes money');
    }
  }, 60_000);

  it('nothing for ESS (first party), for PENDING_REVIEW -> ACTIVE, or for an update that does not change the status', async () => {
    await revision(1, 'ess-1', 'NEW', { name: 'ESS AC', price: 40000 }, ESS);
    await ok(approve(1));
    await revision(2, 'ess-2', 'NEW', { name: 'ESS AC', price: 40000 }, ESS);
    await ok(reject(2, 'No'));
    await ok(status(N, 'ACTIVE'));
    await ok(status(A, 'ACTIVE'));
    await ok(api(db, `UPDATE public.sellers SET phone = '1' WHERE id = '${A}'`));
    await ok(request(1, ESS));
    await ok(api(db, `UPDATE public.seller_change_requests SET status = 'REJECTED', reviewed_by = '${STAFF}', reviewed_at = now(), reason = 'No' WHERE id = '${C(1)}'`));
    await revision(3, 'a-1', 'NEW', { name: 'Draft', price: 40000 });
    await ok(api(db, `UPDATE public.ess_product_revisions SET status = 'WITHDRAWN' WHERE id = '${R(3)}'`));
    expect(await count()).toBe(0);
  }, 60_000);

  it('a rolled-back approval leaves no message', async () => {
    await revision(1, 'new-1', 'NEW', { name: 'Cool AC', price: 40000 });
    const inside = await run(db, `BEGIN; ${approveSql(1)}; SELECT count(*)::int AS n FROM public.seller_notifications;`);
    expect(inside.rows).toEqual([{ n: 1 }]);
    await db.exec('ROLLBACK');
    expect(await count()).toBe(0);
    await ok(approve(1));
    expect(await count()).toBe(1);
  }, 60_000);

  it('service_role cannot DELETE a message or change its kind, subject or seller_id; anon and authenticated have no access', async () => {
    await ok(status(A, 'SUSPENDED'));
    for (const sql of [
      'DELETE FROM public.seller_notifications', 'TRUNCATE public.seller_notifications',
      `UPDATE public.seller_notifications SET kind = 'LISTING_APPROVED'`, `UPDATE public.seller_notifications SET subject = 'x'`,
      `UPDATE public.seller_notifications SET seller_id = '${B}'`, `UPDATE public.seller_notifications SET note = 'x'`,
      'DELETE FROM public.seller_change_requests', 'TRUNCATE public.seller_change_requests',
      `UPDATE public.seller_change_requests SET payload = '{}'`, `UPDATE public.seller_change_requests SET base = '{}'`,
      `UPDATE public.seller_change_requests SET seller_id = '${B}'`,
    ]) expect((await api(db, sql)).code, sql).toBe('42501');
    // What the API does need: mark as read, and add a late-price message once (a second insert of the same key adds nothing).
    await ok(api(db, `UPDATE public.seller_notifications SET read_at = now(), read_by = '${OWNER}' WHERE read_at IS NULL`));
    const late = `INSERT INTO public.seller_notifications (seller_id, kind, entity_id, subject, source_key)
      VALUES ('${A}', 'ENQUIRY_OVERDUE', '${I(1)}', 'WEB-1', 'overdue:${I(1)}:${A}') ON CONFLICT (source_key) DO NOTHING RETURNING id`;
    await ok(api(db, late));
    await ok(api(db, late));
    expect(await rowsOf(db, `SELECT kind, read_by FROM public.seller_notifications ORDER BY kind`)).toEqual([
      { kind: 'ENQUIRY_OVERDUE', read_by: null }, { kind: 'SELLER_SUSPENDED', read_by: OWNER }]);
    for (const role of ['anon', 'authenticated']) {
      for (const table of ['seller_notifications', 'seller_change_requests']) {
        const r = await rowsOf(db, `SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) p WHERE has_table_privilege('${role}', 'public.${table}', p)`);
        expect(r, `${role} ${table}`).toEqual([]);
        expect((await run(db, `BEGIN; SET LOCAL ROLE ${role}; SELECT * FROM public.${table}; COMMIT;`)).code).toBe('42501');
      }
    }
    expect(await rowsOf(db, `SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('seller_notifications', 'seller_change_requests') ORDER BY relname`))
      .toEqual([{ relname: 'seller_change_requests', relrowsecurity: true }, { relname: 'seller_notifications', relrowsecurity: true }]);
    expect(await rowsOf(db, `SELECT policyname FROM pg_policies WHERE tablename IN ('seller_notifications', 'seller_change_requests')`)).toEqual([]);
  }, 60_000);

  it('functions: search_path empty, owner postgres; EXECUTE only on apply_seller_change_request and only for service_role', async () => {
    const fns = await rowsOf(db, `SELECT p.proname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner,
        (SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END, ',' ORDER BY 1)
           FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee <> p.proowner) AS callers
      FROM pg_proc p WHERE p.proname LIKE 'notify\\_seller\\_%' OR p.proname IN ('apply_seller_change_request', 'seller_change_requests_decided_immutable') ORDER BY 1`);
    const f = (proname: string, prosecdef: boolean, callers: string | null = null) => ({ proname, prosecdef, proconfig: ['search_path=""'], owner: 'postgres', callers });
    expect(fns).toEqual([
      f('apply_seller_change_request', false, 'service_role'),
      f('notify_seller_change_request', true), f('notify_seller_enquiry', true), f('notify_seller_listing', true), f('notify_seller_status', true),
      f('seller_change_requests_decided_immutable', false),
    ]);
  }, 60_000);

  it('a second PENDING request for one seller -> 23505; a decided request cannot change; REJECTED without a reason -> 23514', async () => {
    await ok(request(1));
    expect((await request(2)).code).toBe('23505');
    await ok(request(3, B));
    const decide = (set: string) => api(db, `UPDATE public.seller_change_requests SET ${set} WHERE id = '${C(1)}'`);
    const by = `reviewed_by = '${STAFF}', reviewed_at = now()`;
    expect((await decide(`status = 'REJECTED', ${by}`)).code).toBe('23514');
    expect((await decide(`status = 'REJECTED', ${by}, reason = '  '`)).code).toBe('23514');
    expect((await decide(`status = 'REJECTED', reason = 'No'`)).code).toBe('23514');                 // no reviewer
    expect((await decide(`status = 'APPLIED', reviewed_by = '${STAFF}'`)).code).toBe('23514');       // no time
    expect((await decide(by)).code).toBe('23514');                                                   // still PENDING
    expect(await count()).toBe(0);
    await ok(decide(`status = 'REJECTED', ${by}, reason = 'Send the GST certificate'`));
    expect(await messages()).toEqual([{ seller_id: A, kind: 'CHANGE_REQUEST_DECIDED', entity_id: C(1), subject: 'REJECTED', note: 'Send the GST certificate', source_key: `change:${C(1)}` }]);
    for (const set of [`status = 'PENDING', reviewed_by = NULL, reviewed_at = NULL, reason = NULL`, `reason = 'Other'`, `status = 'APPLIED'`]) {
      expect((await decide(set)).code, set).toBe('23514');
    }
    expect((await run(db, `UPDATE public.seller_change_requests SET payload = '{}' WHERE id = '${C(1)}'`)).code).toBe('23514'); // the table owner too
    await ok(request(2)); // a decided request frees the seller
  }, 60_000);

  it('customer_removed_at and customer_removed_by: both or none', async () => {
    await db.exec(`INSERT INTO public.web_intakes (id, kind, contact_name, contact_phone, consent_privacy) VALUES ('${I(1)}', 'BASKET', 'C', '9999999999', true);
      INSERT INTO public.web_intake_items (intake_id, line_no, item_type, seller_id, item_name) VALUES ('${I(1)}', 1, 'PRODUCT', '${A}', 'x');`);
    const set = (s: string) => api(db, `UPDATE public.web_intake_items SET ${s}`);
    expect((await set('customer_removed_at = now()')).code).toBe('23514');
    expect((await set(`customer_removed_by = '${STAFF}'`)).code).toBe('23514');
    await ok(set(`customer_removed_at = now(), customer_removed_by = '${STAFF}'`));
  }, 60_000);

  it('apply: seller and request change together; wrong p_seller_updated_at -> SELLER_CHANGED and nothing changed', async () => {
    await ok(request(1));
    const before = await sellerRow();
    for (const at of [`${updatedAt()} + interval '1 microsecond'`, 'NULL']) {
      const r = await applyRequest(1, { phone: '9000000002' }, at);
      expect(r.code).toBe('P0001');
      expect(r.error).toMatch(/^SELLER_CHANGED: /);
    }
    expect(await sellerRow()).toBe(before);
    expect(await requestRow(1)).toEqual(PENDING);
    // A value the table refuses undoes everything too.
    expect((await applyRequest(1, { phone: '9000000002', legal_name: null })).code).toBe('23502');
    expect(await sellerRow()).toBe(before);
    expect(await requestRow(1)).toEqual(PENDING);

    const all = { legal_name: 'New A', trade_name: 'Trade', gstin: '27AAAAA0000A1Z5', address: 'Street 1', phone: '9000000002', email: 'a@example.invalid',
      grievance_officer_name: 'G', grievance_officer_email: 'g@example.invalid', grievance_officer_phone: '9000000003', return_policy: 'Ten days' };
    await ok(applyRequest(1, { ...all, verification: { note: 'x' }, verified_at: '2026-12-20T10:00:00.123456+00:00', verified_by: STAFF, reverify_due_on: '2027-12-20' }));
    expect(await rowsOf(db, `SELECT ${Object.keys(all).join(', ')} FROM public.sellers WHERE id = '${A}'`)).toEqual([all]);
    expect(await rowsOf(db, `SELECT verification, verified_at = '2026-12-20 10:00:00.123456+00' AS at, verified_by, reverify_due_on::text AS due, status, seller_code FROM public.sellers WHERE id = '${A}'`))
      .toEqual([{ verification: { note: 'x' }, at: true, verified_by: STAFF, due: '2027-12-20', status: 'ACTIVE', seller_code: 'R24A' }]);
    expect(await requestRow(1)).toEqual(APPLIED);
    expect(await messages()).toEqual([{ seller_id: A, kind: 'CHANGE_REQUEST_DECIDED', entity_id: C(1), subject: 'APPLIED', note: null, source_key: `change:${C(1)}` }]);
    // Keys left out keep their value; a null clears.
    await ok(request(2));
    await ok(applyRequest(2, { trade_name: null }));
    expect(await rowsOf(db, `SELECT ${Object.keys(all).join(', ')} FROM public.sellers WHERE id = '${A}'`)).toEqual([{ ...all, trade_name: null }]);
  }, 60_000);

  it('apply moves sellers.updated_at: a save that holds the old value matches no row', async () => {
    await ok(request(1));
    const old = (await rowsOf(db, `SELECT ${updatedAt()}::text AS t`))[0].t;
    await ok(applyRequest(1, { phone: '9000000002' }));
    await ok(api(db, `UPDATE public.sellers SET phone = 'old' WHERE id = '${A}' AND updated_at = '${old}'`));
    expect(await rowsOf(db, `SELECT phone, updated_at > '${old}' AS moved FROM public.sellers WHERE id = '${A}'`)).toEqual([{ phone: '9000000002', moved: true }]);
  }, 60_000);

  it('apply: a cleared verification is SQL NULL; {} changes only the request', async () => {
    await db.exec(`UPDATE public.sellers SET verification = '{"note": "ok"}', verified_at = now(), verified_by = '${STAFF}', reverify_due_on = '2027-12-01' WHERE id = '${A}'`);
    await ok(request(1));
    const before = await sellerRow();
    await ok(applyRequest(1, {}));
    expect(await sellerRow()).toBe(before);
    expect(await requestRow(1)).toEqual(APPLIED);
    await ok(request(2));
    await ok(applyRequest(2, { legal_name: 'New A', verification: null, verified_at: null, verified_by: null, reverify_due_on: '2026-12-25' }));
    expect(await rowsOf(db, `SELECT legal_name, verification IS NULL AS cleared, verified_at, verified_by, reverify_due_on::text AS due FROM public.sellers WHERE id = '${A}'`))
      .toEqual([{ legal_name: 'New A', cleared: true, verified_at: null, verified_by: null, due: '2026-12-25' }]);
  }, 60_000);

  it('apply: status, is_first_party or seller_code in p_updates -> INVALID_PAYLOAD; an already decided request -> NOT_PENDING', async () => {
    await ok(request(1));
    const before = await sellerRow();
    const refused = async (p: Promise<Ran>, text: RegExp) => { const r = await p; expect(r.error).toMatch(text); expect(r.code).toBe('P0001'); };
    for (const [key, value] of [['status', 'SUSPENDED'], ['is_first_party', true], ['seller_code', 'X1'], ['updated_at', '2026-01-01'], ['legalName', 'x']] as const) {
      await refused(applyRequest(1, { phone: '1', [key]: value }), new RegExp(`^INVALID_PAYLOAD: .*${key}`));
    }
    await refused(applyRequest(1, null), /^INVALID_PAYLOAD: /);
    await refused(applyRequest(1, ['phone']), /^INVALID_PAYLOAD: /);
    await refused(applyRequest(1, {}, updatedAt(), null), /^INVALID_PAYLOAD: /);
    await refused(applyRequest(9, {}), /^REQUEST_NOT_FOUND: /);
    expect(await sellerRow()).toBe(before);
    expect(await requestRow(1)).toEqual(PENDING);
    await ok(applyRequest(1, { phone: '9000000002' }));
    const after = await sellerRow();
    await refused(applyRequest(1, { phone: '9000000003' }), /^NOT_PENDING: /);
    expect(await sellerRow()).toBe(after);
    expect(await count()).toBe(1);
  }, 60_000);
});

describe('seller_messages rollback (PGlite)', () => {
  it('rollback restores the schema fingerprint; it refuses while seller_change_requests has rows or any customer_removed_at is set', async () => {
    const db = await baseDb();
    try {
      const before = await state(db);
      await ok(applyMigration(db));
      const applied = await state(db);
      expect(applied).not.toBe(before);
      await db.exec(`INSERT INTO public.seller_change_requests (id, seller_id, requested_by, payload, base, status, reviewed_by, reviewed_at) VALUES ('${C(1)}', '${A}', '${OWNER}', '{}', '{}', 'APPLIED', '${STAFF}', now());
        INSERT INTO public.web_intakes (id, kind, contact_name, contact_phone, consent_privacy) VALUES ('${I(1)}', 'BASKET', 'C', '9999999999', true);
        INSERT INTO public.web_intake_items (intake_id, line_no, item_type, seller_id, item_name, customer_removed_at, customer_removed_by) VALUES ('${I(1)}', 1, 'PRODUCT', '${A}', 'x', now(), '${STAFF}');
        UPDATE public.sellers SET status = 'SUSPENDED' WHERE id = '${A}';`);
      expect((await applyRollback(db)).error).toMatch(/^rollback refused: .*1 row\(s\) in public\.seller_change_requests;.*1 web_intake_items row\(s\)/);
      expect(await state(db)).toBe(applied);
      // The clearing statements from the file's header, one at a time: each reason alone still refuses.
      const header = read(ROLLBACK).split('\nBEGIN;')[0];
      const clear = [/DELETE FROM public\.seller_change_requests;/, /UPDATE public\.web_intake_items SET customer_removed_at = NULL, customer_removed_by = NULL\n--\s+WHERE customer_removed_at IS NOT NULL;/]
        .map((re) => header.match(re)![0].replace('\n--', ' '));
      await db.exec(clear[0]);
      expect((await applyRollback(db)).error).toMatch(/^rollback refused: it would lose data: 1 web_intake_items/);
      expect(await state(db)).toBe(applied);
      await db.exec(clear[1]);
      await ok(applyRollback(db));
      expect(await state(db)).toBe(before);
      await ok(applyRollback(db)); // twice is harmless
      expect(await state(db)).toBe(before);
      // The business actions work without it, and it can be applied again.
      await ok(run(db, `UPDATE public.sellers SET status = 'ACTIVE' WHERE id = '${A}'; UPDATE public.web_intake_items SET seller_notified_at = now();`));
      await ok(applyMigration(db));
      expect(await state(db)).toBe(applied);
    } finally {
      await db.close();
    }
  }, 60_000);
});

describe('seller_messages migration and rollback (static)', () => {
  it('no transaction control or dynamic SQL; locks come first, in the documented order', () => {
    const mig = read(MIGRATION);
    expect(() => lib.checkPreludeFile(mig)).not.toThrow();
    const c = code(mig);
    expect(c).not.toMatch(/\bEXECUTE\s+(format\(|')/i);
    expect([...c.matchAll(/^LOCK TABLE public\.(\w+)/gm)].map((m) => m[1])).toEqual(['ess_product_revisions', 'web_intake_items', 'sellers', 'activity_logs']);
    expect(c.trim()).toMatch(/^LOCK TABLE public\.ess_product_revisions/);
  });

  it('the rollback is one transaction with a lock_timeout and removes the history rows', () => {
    const rb = read(ROLLBACK);
    expect(() => lib.preludeBody(rb)).not.toThrow();
    const c = code(rb);
    expect(c).toMatch(/^\s*BEGIN;\s+SET LOCAL lock_timeout = '10s';/);
    expect(c).toContain(`DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261220000000'`);
    expect(c).toContain(`DELETE FROM public._staging_applied_migrations WHERE name = '20261220000000_seller_messages.sql'`);
  });
});

describe('seller_messages staging test (PGlite dry run, as run-staging-sql-test.cjs runs it)', () => {
  it('gives the declared rows, all PASS, with the migration as a prelude, and leaves nothing behind', async () => {
    // Other ids and codes in the base, so the staging file's own fixture rows (24000000-…, R24A …) do not clash.
    const db = await baseDb(true, BASE.replace(/24000000-/g, '25000000-').replace(/'R24([ABN])'/g, "'B24$1'"));
    try {
      const before = await state(db);
      const t = read(STAGING_TEST);
      const { expectedRows } = lib.checkTestFile(t);
      await db.exec('BEGIN');
      await db.exec(read(MIGRATION));
      const results = await db.exec(lib.withoutLeadingBegin(t)); // ends with the test file's ROLLBACK
      const rows = results.flatMap((r) => r.rows as Row[]).filter((row) => typeof row.result === 'string') as { test: string; result: string }[];
      expect(rows.filter((r) => r.result !== 'PASS')).toEqual([]);
      expect(lib.evaluate(rows, expectedRows)).toEqual({ ok: true, problems: [] });
      expect(await state(db)).toBe(before);
    } finally {
      await db.close();
    }
  }, 60_000);
});
