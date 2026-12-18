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
CREATE TABLE public.ess_products (id text PRIMARY KEY, name text NOT NULL, seller_id uuid REFERENCES public.sellers(id),
  is_published boolean NOT NULL DEFAULT true);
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

  it('the migration guards first, then adds the column, then backfills, then replaces the function', () => {
    const c = code(mig);
    const guard = c.indexOf('SELLER_LISTINGS_GUARD');
    const column = c.indexOf(`ALTER TABLE public.ess_products ADD COLUMN IF NOT EXISTS taken_down_by_kind text NULL CHECK (taken_down_by_kind IN ('STAFF','SELLER'))`);
    const backfill = c.search(/UPDATE public\.ess_products\s+SET taken_down_by_kind = 'STAFF'\s+WHERE is_published = false AND taken_down_by_kind IS NULL/);
    const fn = c.indexOf('CREATE OR REPLACE FUNCTION public.add_seller_user');
    expect(guard).toBeGreaterThan(0);
    expect(column).toBeGreaterThan(guard);
    expect(backfill).toBeGreaterThan(column);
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
  it('gives 10 rows, all PASS, with the migration as a prelude inside the test transaction', async () => {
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
      expect(rows).toHaveLength(10);
      expect(await hasColumn(db)).toBe(false); // everything was rolled back
    } finally {
      await db.close();
    }
  }, 60_000);
});

describe('seller_listings staging test (static)', () => {
  const t = read(STAGING_TEST);
  it('declares 10 rows R22DB-01 .. R22DB-10, each once, each a PASS/FAIL row, and rolls everything back', () => {
    expect(lib.checkTestFile(t)).toEqual({ expectedRows: 10 });
    const ids = [...t.matchAll(/^SELECT 'R22DB-(\d\d) /gm)].map((m) => m[1]);
    expect(ids).toEqual(Array.from({ length: 10 }, (_, i) => String(i + 1).padStart(2, '0')));
    expect(code(t).match(/THEN 'PASS' ELSE 'FAIL' END;/g)).toHaveLength(10);
    expect(t).toContain('--prelude supabase/migrations/20261219000000_seller_listings.sql');
    expect(code(t).trim()).toMatch(/ROLLBACK;$/);
  });
});
