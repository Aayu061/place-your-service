import { PGlite } from '@electric-sql/pglite';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';

// S14 R2.2 Task 2: the seller_listings migration (taken_down_by_kind, the first-party refusal in add_seller_user, the guard)
// and its rollback, run on a local PGlite database (no remote database). The R2.1 migration is applied first, as on live.
// supabase/tests/seller_listings.staging.sql repeats the main checks on staging.
const ROOT = path.join(__dirname, '..', '..');
const R21 = path.join(ROOT, 'supabase', 'migrations', '20261218000000_seller_users.sql');
const MIGRATION = path.join(ROOT, 'supabase', 'migrations', '20261219000000_seller_listings.sql');
const ROLLBACK = path.join(ROOT, 'supabase', 'rollback', '20261219_seller_listings_rollback.sql');
const PRODUCTS = path.join(ROOT, 'supabase', 'migrations', '20261115180000_ess_tables_and_speed_indexes.sql');
const STOREFRONT = path.join(ROOT, 'supabase', 'migrations', '20261119010000_ess_storefront_foundations.sql');
const R1 = path.join(ROOT, 'supabase', 'migrations', '20261210000000_marketplace_r1.sql');
const LEGAL = path.join(ROOT, 'supabase', 'migrations', '20261215000000_listing_legal_details.sql');
const STAGING_TEST = path.join(ROOT, 'supabase', 'tests', 'seller_listings.staging.sql');
const read = (f: string) => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n'); // the checkout may use CRLF
/** The SQL without -- comment lines. */
const code = (sql: string) => sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
/** One CREATE OR REPLACE FUNCTION public.<name>( ... up to its closing $function$; */
function fnText(sql: string, name: string): string {
  const m = sql.match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?\\n\\$function\\$;`));
  if (!m) throw new Error(`${name} not found`);
  return m[0];
}
/** The part of a migration from `from` up to (not including) `to`, so the fixture uses the real SQL. */
function slice(file: string, from: string, to: string): string {
  const sql = read(file);
  const a = sql.indexOf(from);
  const b = sql.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`${path.basename(file)}: "${from}" .. "${to}" not found`);
  return sql.slice(a, b);
}
/** Whitespace-insensitive form, for comparing function texts. */
const norm = (s: string) => s.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();

const lib = createRequire(__filename)(path.join(ROOT, 'server', 'scripts', 'staging-sql-test-lib.cjs'));

// A live-like database before R2.1: the tables R2.1 and R2.2 touch, with the columns they use.
const BASE = `
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
CREATE TABLE auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now());
CREATE SCHEMA supabase_migrations;
CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);
INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ('20261217000000', 'close_legacy_api_access');
CREATE TABLE public.profiles (id uuid PRIMARY KEY, full_name text, email text);
CREATE TABLE public.sellers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), seller_code text UNIQUE, legal_name text,
  status text NOT NULL, is_first_party boolean NOT NULL DEFAULT false);
CREATE UNIQUE INDEX uq_sellers_single_first_party ON public.sellers (is_first_party) WHERE is_first_party;
CREATE TABLE public.staff (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), profile_id uuid REFERENCES public.profiles(id), role text,
  is_active boolean NOT NULL DEFAULT true);
CREATE TABLE public.app_role_grants (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), profile_id uuid NOT NULL REFERENCES public.profiles(id),
  role text NOT NULL, granted_by uuid, granted_at timestamptz NOT NULL DEFAULT now(), revoked_by uuid, revoked_at timestamptz);
CREATE TABLE public.activity_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_profile_id uuid, action text, entity_type text,
  entity_id text, details jsonb);
CREATE TABLE public.integration_clients (client_code text PRIMARY KEY, scopes text[] NOT NULL DEFAULT '{}');
INSERT INTO public.integration_clients VALUES ('ESS_WEB', ARRAY['catalog:read', 'admin:access', 'portal:access']);
-- The real ess_products, its real updated_at trigger, the real revisions table with its triggers, the real approve function.
${slice(PRODUCTS, 'CREATE TABLE IF NOT EXISTS public.ess_products (', 'CREATE INDEX')}
${slice(STOREFRONT, 'ALTER TABLE public.ess_products ADD COLUMN IF NOT EXISTS seller_id', 'UPDATE public.ess_products')}
${slice(STOREFRONT, 'CREATE OR REPLACE FUNCTION public.ess_products_default_seller()', '-- 4. Basket lines')}
${slice(R1, 'CREATE TABLE IF NOT EXISTS public.ess_product_revisions (', '-- ============================================================================\n-- 3. Approve or reject')}
${read(LEGAL)}
-- People: 0 = the actor (staff), 1..5 = people to invite. Sellers: ESS (first party), A (ACTIVE), S (SUSPENDED).
INSERT INTO auth.users SELECT ('22000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid, 'p' || n || '@example.invalid' FROM generate_series(0, 5) n;
INSERT INTO public.profiles SELECT ('22000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid, 'P ' || n, 'p' || n || '@example.invalid' FROM generate_series(0, 5) n;
INSERT INTO public.sellers (id, seller_code, legal_name, status, is_first_party) VALUES
  ('22000000-0000-0000-5e11-000000000000', 'ESS', 'ESS', 'ACTIVE', true),
  ('22000000-0000-0000-5e11-000000000001', 'R22A', 'Seller A', 'ACTIVE', false),
  ('22000000-0000-0000-5e11-000000000002', 'R22S', 'Seller S', 'SUSPENDED', false);
INSERT INTO public.ess_products (id, name, seller_id, is_published) VALUES
  ('shown-1', 'Shown', '22000000-0000-0000-5e11-000000000000', true),
  ('hidden-1', 'Hidden', '22000000-0000-0000-5e11-000000000000', false),
  ('hidden-2', 'Hidden A', '22000000-0000-0000-5e11-000000000001', false);`;

const P = (n: number) => `22000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const ESS = '22000000-0000-0000-5e11-000000000000';
const SELLER_A = '22000000-0000-0000-5e11-000000000001';
const SELLER_S = '22000000-0000-0000-5e11-000000000002';
const add = (seller: string, person: number, role = 'MEMBER') =>
  `SELECT (public.add_seller_user('${seller}', '${P(person)}', '${role}', '${P(0)}')).id AS id;`;

// A schema fingerprint: columns, relations with their grants, functions with their grants and definitions, triggers,
// constraints, scopes and the history.
const STATE = `SELECT md5(string_agg(line, E'\\n' ORDER BY line)) s FROM (
  SELECT 'col ' || table_schema || '.' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '') AS line
    FROM information_schema.columns WHERE table_schema IN ('public', 'auth')
  UNION ALL SELECT 'rel ' || n.nspname || '.' || c.relname || ' ' || c.relkind::text || ' ' || coalesce(c.relacl::text, '') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'auth')
  UNION ALL SELECT 'fn ' || p.oid::regprocedure::text || ' ' || coalesce(p.proacl::text, '') || ' ' || pg_get_userbyid(p.proowner) || ' ' || pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'
  UNION ALL SELECT 'trg ' || t.tgrelid::regclass::text || ' ' || t.tgname FROM pg_trigger t WHERE NOT t.tgisinternal
  UNION ALL SELECT 'con ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace, 'auth'::regnamespace)
  UNION ALL SELECT 'scope ' || client_code || ' ' || array_to_string(scopes, ',') FROM public.integration_clients
  UNION ALL SELECT 'hist ' || version FROM supabase_migrations.schema_migrations) z`;

/** Runs sql; on error rolls back an open transaction and returns the message. */
async function run(db: PGlite, sql: string): Promise<{ error: string | null; rows: Record<string, unknown>[] }> {
  try {
    const r = await db.exec(sql);
    return { error: null, rows: (r[r.length - 1]?.rows ?? []) as Record<string, unknown>[] };
  } catch (e) {
    await db.exec('ROLLBACK').catch(() => {});
    return { error: (e as Error).message, rows: [] };
  }
}
/** The migration as the staging runner and the live paste file run it: in a transaction, with the history row. */
const applyMigration = (db: PGlite) => run(db, `BEGIN;\n${read(MIGRATION)}\n;INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20261219000000', 'seller_listings') ON CONFLICT (version) DO NOTHING;\nCOMMIT;`);
const applyRollback = (db: PGlite) => run(db, read(ROLLBACK));
const state = async (db: PGlite) => ((await db.query<{ s: string }>(STATE)).rows[0]).s;
const hasColumn = async (db: PGlite) => (await db.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ess_products' AND column_name = 'taken_down_by_kind'`)).rows[0].n === 1;

/** A database with R2.1 applied (its history row included). */
async function r21db(base = BASE): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(base);
  await db.exec(`BEGIN;\n${read(R21)}\n;INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ('20261218000000', 'seller_users');\nCOMMIT;`);
  return db;
}

describe('seller_listings migration (PGlite)', () => {
  let db: PGlite;
  beforeEach(async () => { db = await r21db(); }, 60_000);
  afterEach(async () => { await db.close(); });

  it('adds taken_down_by_kind with the check', async () => {
    const m = await applyMigration(db);
    expect(m.error).toBeNull();
    const col = (await db.query<{ data_type: string; is_nullable: string; column_default: string | null }>(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'ess_products' AND column_name = 'taken_down_by_kind'`)).rows;
    expect(col).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);
    const bad = await run(db, `UPDATE public.ess_products SET taken_down_by_kind = 'OTHER' WHERE id = 'shown-1'`);
    expect(bad.error).toMatch(/check constraint/);
    await expect(db.query(`INSERT INTO public.ess_products (id, name, taken_down_by_kind) VALUES ('x', 'x', 'OTHER')`))
      .rejects.toMatchObject({ code: '23514' });
    for (const v of ["'STAFF'", "'SELLER'", 'NULL']) {
      expect((await run(db, `UPDATE public.ess_products SET taken_down_by_kind = ${v} WHERE id = 'shown-1'`)).error, v).toBeNull();
    }
    // An old (R2.1) insert that does not name the column gets NULL.
    await db.exec(`INSERT INTO public.ess_products (id, name) VALUES ('old-style', 'Old')`);
    expect((await db.query(`SELECT taken_down_by_kind FROM public.ess_products WHERE id = 'old-style'`)).rows).toEqual([{ taken_down_by_kind: null }]);
  }, 60_000);

  it('backfills hidden products to STAFF and leaves shown ones NULL', async () => {
    expect((await applyMigration(db)).error).toBeNull();
    const rows = (await db.query(`SELECT id, taken_down_by_kind FROM public.ess_products ORDER BY id`)).rows;
    expect(rows).toEqual([
      { id: 'hidden-1', taken_down_by_kind: 'STAFF' },
      { id: 'hidden-2', taken_down_by_kind: 'STAFF' },
      { id: 'shown-1', taken_down_by_kind: null },
    ]);
  }, 60_000);

  it('add_seller_user refuses a first-party seller with SELLER_IS_FIRST_PARTY', async () => {
    expect((await applyMigration(db)).error).toBeNull();
    const r = await db.query(add(ESS, 1)).then(() => null, (e: { code?: string; message: string }) => e);
    expect(r?.code).toBe('P0001');
    expect(r?.message).toBe("SELLER_IS_FIRST_PARTY: ESS's own seller cannot have seller users");
    expect((await db.query(`SELECT count(*)::int AS n FROM public.seller_users`)).rows).toEqual([{ n: 0 }]);
    // As the API calls it (service_role), too.
    const asApi = await run(db, `BEGIN; SET LOCAL ROLE service_role; ${add(ESS, 1)} COMMIT;`);
    expect(asApi.error).toMatch(/^SELLER_IS_FIRST_PARTY:/);
  }, 60_000);

  it('add_seller_user still adds to an ordinary ACTIVE seller', async () => {
    expect((await applyMigration(db)).error).toBeNull();
    const r = await run(db, `BEGIN; SET LOCAL ROLE service_role; ${add(SELLER_A, 1, 'OWNER')} COMMIT;`);
    expect(r.error).toBeNull();
    const rows = (await db.query(`SELECT seller_id, profile_id, role, granted_by, must_change_password, revoked_at FROM public.seller_users`)).rows;
    expect(rows).toEqual([{ seller_id: SELLER_A, profile_id: P(1), role: 'OWNER', granted_by: P(0), must_change_password: true, revoked_at: null }]);
    // The R2.1 refusals are unchanged.
    expect((await run(db, add(SELLER_S, 2))).error).toMatch(/^SELLER_NOT_ACTIVE: the seller is SUSPENDED/);
    expect((await run(db, add(SELLER_A, 1))).error).toMatch(/^PERSON_IS_SELLER_USER:/);
    expect((await run(db, `SELECT public.add_seller_user('${SELLER_A}', '${P(2)}', 'BOSS', '${P(0)}')`)).error).toMatch(/^INVALID_ROLE:/);
    for (const n of [2, 3]) expect((await run(db, add(SELLER_A, n))).error).toBeNull();
    expect((await run(db, add(SELLER_A, 4))).error).toMatch(/^SELLER_USER_LIMIT:/);
  }, 60_000);

  it('stops before any change when an active seller_users row is on a first-party seller', async () => {
    // R2.1 allowed it (ESS is ACTIVE); the R2.2 migration must refuse to run until it is resolved.
    expect((await run(db, add(ESS, 1))).error).toBeNull();
    const before = await state(db);
    const m = await applyMigration(db);
    expect(m.error).toMatch(/^SELLER_LISTINGS_GUARD: an active seller user belongs to the first-party seller\. Resolve it first\./);
    expect(await hasColumn(db)).toBe(false);
    expect(await state(db)).toBe(before);
    // A revoked membership on the first-party seller does not block.
    await db.exec(`SELECT public.revoke_seller_user((SELECT id FROM public.seller_users WHERE profile_id = '${P(1)}'), '${P(0)}')`);
    expect((await applyMigration(db)).error).toBeNull();
    expect(await hasColumn(db)).toBe(true);
  }, 60_000);

  it('is safe to run twice', async () => {
    expect((await applyMigration(db)).error).toBeNull();
    // A SELLER take-down made between the two runs is kept (the backfill only fills NULLs).
    await db.exec(`UPDATE public.ess_products SET taken_down_by_kind = 'SELLER' WHERE id = 'hidden-2'`);
    const once = await state(db);
    const second = await applyMigration(db);
    expect(second.error).toBeNull();
    expect(await state(db)).toBe(once);
    const checks = (await db.query(`SELECT count(*)::int AS n FROM pg_constraint
      WHERE conrelid = 'public.ess_products'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%taken_down_by_kind%'`)).rows;
    expect(checks).toEqual([{ n: 1 }]);
    expect((await db.query(`SELECT taken_down_by_kind FROM public.ess_products WHERE id = 'hidden-2'`)).rows).toEqual([{ taken_down_by_kind: 'SELLER' }]);
  }, 60_000);

  it('rollback: after both apps are reverted the R2.1 shape is back', async () => {
    const r21State = await state(db);
    const r21Def = (await db.query<{ d: string }>(`SELECT pg_get_functiondef('public.add_seller_user(uuid, uuid, text, uuid)'::regprocedure) AS d`)).rows[0].d;
    expect((await applyMigration(db)).error).toBeNull();
    await db.exec(`UPDATE public.ess_products SET taken_down_by_kind = 'SELLER' WHERE id = 'shown-1'`); // R2.2 data is lost, by design
    const rb = await applyRollback(db);
    expect(rb.error).toBeNull();
    expect(await hasColumn(db)).toBe(false);
    const def = (await db.query<{ d: string }>(`SELECT pg_get_functiondef('public.add_seller_user(uuid, uuid, text, uuid)'::regprocedure) AS d`)).rows[0].d;
    expect(def).toBe(r21Def);
    expect(def).not.toContain('SELLER_IS_FIRST_PARTY');
    // Everything else as R2.1 left it: grants, owner, the history (20261219000000 gone), whether each product is hidden.
    expect(await state(db)).toBe(r21State);
    expect((await db.query(`SELECT id, is_published FROM public.ess_products ORDER BY id`)).rows).toEqual([
      { id: 'hidden-1', is_published: false }, { id: 'hidden-2', is_published: false }, { id: 'shown-1', is_published: true }]);
    // The R2.1 behaviour is back: R2.1 allowed the (always ACTIVE) first-party seller, so the R2.1 code runs as before.
    expect((await run(db, `BEGIN; SET LOCAL ROLE service_role; ${add(SELLER_A, 1)} COMMIT;`)).error).toBeNull();
    expect((await run(db, add(ESS, 2))).error).toBeNull();
  }, 60_000);

  it('rollback twice is harmless', async () => {
    expect((await applyMigration(db)).error).toBeNull();
    expect((await applyRollback(db)).error).toBeNull();
    const once = await state(db);
    expect((await applyRollback(db)).error).toBeNull();
    expect(await state(db)).toBe(once);
    // And the migration can be applied again afterwards.
    expect((await applyMigration(db)).error).toBeNull();
    expect(await hasColumn(db)).toBe(true);
  }, 60_000);
});

// The real trigger sets ess_products.updated_at = now() on every update, so the backfill moves it on every hidden product.
// Approval refuses a CHANGE whose base_updated_at is not the product's updated_at (LIVE_CHANGED).
describe('seller_listings backfill and open change drafts (PGlite)', () => {
  const R = (n: number) => `22000000-0000-0000-4e40-${String(n).padStart(12, '0')}`;
  const LIVE_AT = '2026-12-01 10:00:00.123456+00';
  const STALE_AT = '2026-11-30 10:00:00.123456+00';
  let db: PGlite;
  beforeEach(async () => {
    db = await r21db();
    await db.exec(`
      INSERT INTO public.ess_products (id, name, seller_id, is_published, price, updated_at) VALUES
        ('h-submitted', 'Hidden, change submitted', '${ESS}', false, 40000, '${LIVE_AT}'),
        ('h-draft', 'Hidden, change in draft', '${SELLER_A}', false, 40000, '${LIVE_AT}'),
        ('h-stale', 'Hidden, change already stale', '${ESS}', false, 40000, '${LIVE_AT}'),
        ('v-submitted', 'Shown, change submitted', '${ESS}', true, 40000, '${LIVE_AT}');
      INSERT INTO public.ess_product_revisions (id, product_id, seller_id, kind, payload, status, base_updated_at, author_kind, created_by) VALUES
        ('${R(1)}', 'h-submitted', '${ESS}', 'CHANGE', '{"price": 39000}', 'SUBMITTED', '${LIVE_AT}', 'STAFF', '${P(0)}'),
        ('${R(2)}', 'h-draft', '${SELLER_A}', 'CHANGE', '{"price": 38000}', 'DRAFT', '${LIVE_AT}', 'STAFF', '${P(0)}'),
        ('${R(3)}', 'h-stale', '${ESS}', 'CHANGE', '{"price": 37000}', 'SUBMITTED', '${STALE_AT}', 'STAFF', '${P(0)}'),
        ('${R(4)}', 'v-submitted', '${ESS}', 'CHANGE', '{"price": 36000}', 'SUBMITTED', '${LIVE_AT}', 'STAFF', '${P(0)}'),
        ('${R(5)}', 'h-submitted', '${ESS}', 'CHANGE', '{"price": 35000}', 'REJECTED', '${LIVE_AT}', 'STAFF', '${P(0)}'),
        ('${R(6)}', 'not-made-yet', '${ESS}', 'NEW', '{"name": "New", "price": 1000}', 'DRAFT', NULL, 'STAFF', '${P(0)}');`);
  }, 60_000);
  afterEach(async () => { await db.close(); });

  /** Approves as the API does (service_role), with the updated_at the reviewer would load now. */
  const approve = (n: number) => run(db, `BEGIN; SET LOCAL ROLE service_role;
    SELECT public.approve_ess_product_revision('${R(n)}', '${P(0)}', (SELECT updated_at FROM public.ess_product_revisions WHERE id = '${R(n)}'));
    COMMIT;`);
  const priceOf = async (id: string) => (await db.query<{ p: string }>(`SELECT price::text AS p FROM public.ess_products WHERE id = '${id}'`)).rows[0].p;
  /** Every column of every revision and product, as text (microseconds kept). */
  const rows = async () => (await db.query<{ k: string; v: string }>(`SELECT 'rev ' || r.id AS k, r::text AS v FROM public.ess_product_revisions r
    UNION ALL SELECT 'prod ' || p.id, p::text FROM public.ess_products p ORDER BY 1`)).rows;
  const rowOf = async (k: string) => (await rows()).find((r) => r.k === k)!.v;

  it('fixture: a matching draft is approvable before the migration, and any product update ends it (LIVE_CHANGED)', async () => {
    expect((await approve(1)).error).toBeNull();
    await db.exec(`UPDATE public.ess_products SET stock = 3 WHERE id = 'v-submitted'`);
    expect((await approve(4)).error).toMatch(/^LIVE_CHANGED:/);
  }, 60_000);

  it('an open change draft on a backfilled product can still be approved', async () => {
    expect((await applyMigration(db)).error).toBeNull();
    const moved = (await db.query(`SELECT id FROM public.ess_products WHERE id LIKE 'h-%' AND updated_at > '${LIVE_AT}' ORDER BY id`)).rows;
    expect(moved).toEqual([{ id: 'h-draft' }, { id: 'h-stale' }, { id: 'h-submitted' }]); // the trigger did move them
    expect((await approve(1)).error).toBeNull();
    expect(await priceOf('h-submitted')).toBe('39000.00');
    // Not sent yet when the migration ran: sent and approved afterwards.
    await db.exec(`UPDATE public.ess_product_revisions SET status = 'SUBMITTED' WHERE id = '${R(2)}'`);
    expect((await approve(2)).error).toBeNull();
    expect(await priceOf('h-draft')).toBe('38000.00');
    // Approval does not show the product again, and who took it down is kept.
    expect((await db.query(`SELECT is_published, taken_down_by_kind FROM public.ess_products WHERE id IN ('h-submitted', 'h-draft')`)).rows)
      .toEqual([{ is_published: false, taken_down_by_kind: 'STAFF' }, { is_published: false, taken_down_by_kind: 'STAFF' }]);
  }, 60_000);

  it('a draft that was already stale stays refused, and its row is not touched', async () => {
    const before = await rowOf(`rev ${R(3)}`);
    expect((await applyMigration(db)).error).toBeNull();
    expect(await rowOf(`rev ${R(3)}`)).toBe(before);
    expect((await approve(3)).error).toMatch(/^LIVE_CHANGED:/);
    expect(await priceOf('h-stale')).toBe('40000.00');
  }, 60_000);

  it('drafts on shown products, finished revisions and new listings are not touched', async () => {
    const keys = [`rev ${R(4)}`, `rev ${R(5)}`, `rev ${R(6)}`];
    const before = await Promise.all(keys.map(rowOf));
    expect((await applyMigration(db)).error).toBeNull();
    expect(await Promise.all(keys.map(rowOf))).toEqual(before);
    expect((await approve(4)).error).toBeNull();
  }, 60_000);

  it('a second run changes no revision and no product', async () => {
    expect((await applyMigration(db)).error).toBeNull();
    const once = await rows();
    expect((await applyMigration(db)).error).toBeNull();
    expect(await rows()).toEqual(once);
  }, 60_000);

  it('R2.2b: a draft closed by ESS fits the real table (WITHDRAWN with reviewer, time and reason), is final, and frees the product', async () => {
    expect((await applyMigration(db)).error).toBeNull();
    const close = await run(db, `BEGIN; SET LOCAL ROLE service_role;
      UPDATE public.ess_product_revisions SET status = 'WITHDRAWN', reviewed_by = '${P(0)}', reviewed_at = now(), review_reason = 'Left open' WHERE id = '${R(2)}' AND status = 'DRAFT';
      COMMIT;`);
    expect(close.error).toBeNull();
    expect((await db.query(`SELECT status, review_reason, reviewed_by, payload FROM public.ess_product_revisions WHERE id = '${R(2)}'`)).rows)
      .toEqual([{ status: 'WITHDRAWN', review_reason: 'Left open', reviewed_by: P(0), payload: { price: 38000 } }]);
    expect((await run(db, `UPDATE public.ess_product_revisions SET status = 'DRAFT' WHERE id = '${R(2)}'`)).error).not.toBeNull();
    expect((await run(db, `INSERT INTO public.ess_product_revisions (product_id, seller_id, kind, payload, status, base_updated_at, author_kind, created_by)
      SELECT 'h-draft', seller_id, 'CHANGE', '{"price": 1}', 'DRAFT', updated_at, 'SELLER', '${P(0)}' FROM public.ess_products WHERE id = 'h-draft'`)).error).toBeNull();
  }, 60_000);

  it('the rollback leaves the drafts approvable (dropping the column does not move updated_at)', async () => {
    expect((await applyMigration(db)).error).toBeNull();
    expect((await applyRollback(db)).error).toBeNull();
    expect((await approve(1)).error).toBeNull();
    expect((await approve(3)).error).toMatch(/^LIVE_CHANGED:/);
  }, 60_000);
});

describe('seller_listings migration and rollback (static)', () => {
  const mig = read(MIGRATION);
  const r21 = read(R21);
  const rb = read(ROLLBACK);

  it('the migration has no transaction control and is accepted as a staging prelude', () => {
    expect(() => lib.checkPreludeFile(mig)).not.toThrow();
    expect(code(mig)).not.toMatch(/EXECUTE\s+format\(/i);
  });

  it('the new add_seller_user is the R2.1 body plus exactly the first-party check, and keeps its grants and owner', () => {
    const fn = fnText(mig, 'add_seller_user');
    const check = fn.match(/\n  IF EXISTS \(SELECT 1 FROM public\.sellers WHERE id = p_seller AND is_first_party\) THEN\n[\s\S]*?\n  END IF;/);
    expect(check).not.toBeNull();
    expect(check![0]).toContain(`RAISE EXCEPTION 'SELLER_IS_FIRST_PARTY: ESS''s own seller cannot have seller users' USING ERRCODE = 'P0001';`);
    expect(norm(fn.replace(check![0], ''))).toBe(norm(fnText(r21, 'add_seller_user')));
    // After the seller row lock, before the person lock.
    expect(fn.indexOf(check![0])).toBeGreaterThan(fn.indexOf('FOR UPDATE'));
    expect(fn.indexOf(check![0])).toBeLessThan(fn.indexOf('pg_advisory_xact_lock'));
    const c = code(mig);
    expect(c).toContain('REVOKE EXECUTE ON FUNCTION public.add_seller_user(uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;');
    expect(c).toContain('GRANT EXECUTE ON FUNCTION public.add_seller_user(uuid, uuid, text, uuid) TO service_role;');
    expect(c).toContain('ALTER FUNCTION public.add_seller_user(uuid, uuid, text, uuid) OWNER TO postgres;');
  });

  it('the migration locks revisions, then products, then the seller: the order of approve_ess_product_revision', () => {
    const c = code(mig);
    const revisions = c.indexOf('LOCK TABLE public.ess_product_revisions IN EXCLUSIVE MODE;');
    const products = c.indexOf('LOCK TABLE public.ess_products IN ACCESS EXCLUSIVE MODE;');
    const seller = c.indexOf('FROM public.sellers WHERE is_first_party FOR NO KEY UPDATE');
    expect(revisions).toBeGreaterThanOrEqual(0);
    expect(products).toBeGreaterThan(revisions);
    expect(seller).toBeGreaterThan(products);
    expect(c.slice(0, revisions).trim()).toBe(''); // nothing before the first lock
    const fn = code(fnText(read(LEGAL), 'approve_ess_product_revision'));
    const order = [/FROM public\.ess_product_revisions WHERE id = p_revision FOR UPDATE/, /FROM public\.ess_products WHERE id = v_rev\.product_id FOR UPDATE/,
      /FROM public\.sellers WHERE id = v_rev\.seller_id FOR SHARE/].map((re) => fn.search(re));
    expect(order[0]).toBeGreaterThan(0);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('the migration guards first, then adds the column, re-bases, backfills, then replaces the function', () => {
    const c = code(mig);
    const guard = c.indexOf('SELLER_LISTINGS_GUARD');
    const column = c.indexOf(`ALTER TABLE public.ess_products ADD COLUMN IF NOT EXISTS taken_down_by_kind text NULL CHECK (taken_down_by_kind IN ('STAFF','SELLER'))`);
    const backfill = c.search(/UPDATE public\.ess_products\s+SET taken_down_by_kind = 'STAFF'\s+WHERE is_published = false AND taken_down_by_kind IS NULL/);
    const rebase = c.search(/UPDATE public\.ess_product_revisions r\s+SET base_updated_at = now\(\)/);
    const fn = c.indexOf('CREATE OR REPLACE FUNCTION public.add_seller_user');
    expect(guard).toBeGreaterThan(0);
    expect(column).toBeGreaterThan(guard);
    expect(rebase).toBeGreaterThan(column);
    expect(backfill).toBeGreaterThan(rebase);
    expect(fn).toBeGreaterThan(backfill);
  });

  it('the rollback restores the R2.1 add_seller_user verbatim, drops the column and the history row, in one transaction', () => {
    expect(fnText(rb, 'add_seller_user')).toBe(fnText(r21, 'add_seller_user'));
    const c = code(rb);
    expect(c).toMatch(/^\s*BEGIN;/m);
    expect(c).toMatch(/SET LOCAL lock_timeout = '10s';/);
    expect(c).toMatch(/COMMIT;\s*$/);
    expect(c).toContain('ALTER TABLE public.ess_products DROP COLUMN IF EXISTS taken_down_by_kind;');
    expect(c).toContain('REVOKE EXECUTE ON FUNCTION public.add_seller_user(uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;');
    expect(c).toContain('GRANT EXECUTE ON FUNCTION public.add_seller_user(uuid, uuid, text, uuid) TO service_role;');
    expect(c).toContain('ALTER FUNCTION public.add_seller_user(uuid, uuid, text, uuid) OWNER TO postgres;');
    expect(c).toContain(`DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261219000000'`);
    expect(c).toContain(`DELETE FROM public._staging_applied_migrations WHERE name = '20261219000000_seller_listings.sql'`);
    const header = rb.split('\nBEGIN;')[0].replace(/^-- ?/gm, '').replace(/\s+/g, ' ');
    expect(header).toContain(norm('Loses who took each product down (the moderation actor kind); whether it is hidden is kept. Run only after reverting ESS-web and PYS.'));
    expect(() => lib.preludeBody(rb)).not.toThrow();
  });
});

describe('seller_listings staging test (PGlite dry run, as run-staging-sql-test.cjs runs it)', () => {
  it('gives 11 rows, all PASS, with the migration as a prelude inside the test transaction', async () => {
    // The base fixture with other ids and codes, so the staging file's own fixture rows (22000000-…, R22A, R22S) do not clash.
    const db = await r21db(BASE.replace(/22000000-/g, '23000000-').replace(/'R22([AS])'/g, "'B22$1'"));
    try {
      const t = read(STAGING_TEST);
      const { expectedRows } = lib.checkTestFile(t);
      const prelude = read(MIGRATION);
      lib.checkPreludeFile(prelude);
      await db.exec('BEGIN');
      await db.exec(prelude);
      const results = await db.exec(lib.withoutLeadingBegin(t)); // ends with the test file's ROLLBACK
      const rows = results.flatMap((r) => r.rows as Record<string, unknown>[])
        .filter((row) => typeof row.result === 'string') as { test: string; result: string }[];
      const { ok, problems } = lib.evaluate(rows, expectedRows);
      expect(rows.filter((r) => r.result !== 'PASS')).toEqual([]);
      expect(problems).toEqual([]);
      expect(ok).toBe(true);
      expect(rows).toHaveLength(11);
      expect(await hasColumn(db)).toBe(false); // everything was rolled back
    } finally {
      await db.close();
    }
  }, 60_000);
});

describe('seller_listings staging test (static)', () => {
  const t = read(STAGING_TEST);
  it('declares 11 rows R22DB-01 .. R22DB-11, each once, each a PASS/FAIL row, and rolls everything back', () => {
    expect(lib.checkTestFile(t)).toEqual({ expectedRows: 11 });
    const ids = [...t.matchAll(/^SELECT 'R22DB-(\d\d) /gm)].map((m) => m[1]);
    expect(ids).toEqual(Array.from({ length: 11 }, (_, i) => String(i + 1).padStart(2, '0')));
    expect(code(t).match(/THEN 'PASS' ELSE 'FAIL' END;/g)).toHaveLength(11);
    expect(t).toContain('--prelude supabase/migrations/20261219000000_seller_listings.sql');
    expect(code(t).trim()).toMatch(/ROLLBACK;$/);
    // R22DB-11 runs the migration's own two statements again (limited to its fixture products).
    const [rebase, backfill] = [/UPDATE public\.ess_product_revisions r[\s\S]*?;/, /UPDATE public\.ess_products\s+SET taken_down_by_kind[\s\S]*?;/]
      .map((re) => norm(code(read(MIGRATION)).match(re)![0]).replace(/;$/, ''));
    expect(norm(t)).toContain(`${rebase} AND p.id LIKE 'r22-c%'$q$`);
    expect(norm(t)).toContain(`${backfill} AND id LIKE 'r22-c%'$q$`);
  });
});
