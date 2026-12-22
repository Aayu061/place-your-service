-- STAGING ONLY (eqhnaarawjbnjikajfpz). Never run on live. Everything is rolled back.
-- Checks migration 20261219000000_seller_listings.sql (S14 R2.2 Task 2: taken_down_by_kind, the first-party refusal in
-- add_seller_user). Needs R2.1 (20261218000000_seller_users.sql) already on staging.
--   R22DB-01 .. 03  ess_products.taken_down_by_kind: the column, its check, the backfill
--   R22DB-04 .. 05  add_seller_user: refuses the first-party seller; still adds to an ordinary ACTIVE seller
--   R22DB-06 .. 07  add_seller_user: SECURITY DEFINER, owner postgres, search_path="", EXECUTE for service_role only
--   R22DB-08 .. 10  an old R2.1 caller still works: the R2.1 refusals, the named-argument call, product writes without the column
--   R22DB-11        the backfill keeps an open change draft approvable; one that was already stale stays refused
-- The people, sellers and products are fixture rows (made here, as postgres, and undone by the final ROLLBACK). The test runs as
-- postgres; the function calls run as service_role (the API's role).
--
-- Run: node server/scripts/run-staging-sql-test.cjs supabase/tests/seller_listings.staging.sql --prelude supabase/migrations/20261219000000_seller_listings.sql
-- Output: rows (test, result PASS / FAIL). The runner fails on any FAIL or SKIP, or if the row count differs from the line below.
-- expect-rows: 11

BEGIN;
CREATE TEMP TABLE r (test text, result text);
GRANT ALL ON r TO anon, authenticated, service_role;

-- True if running p_sql raises an error with SQLSTATE p_state (and, if given, a message matching p_like).
-- Isolated: whatever p_sql did (including a change that wrongly succeeded) is always rolled back, so a failing probe cannot
-- change what later rows see. p_sql may start with SET LOCAL ROLE ...; (undone with the rest).
CREATE FUNCTION pg_temp.raises(p_sql text, p_state text, p_like text DEFAULT '%') RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  BEGIN
    BEGIN
      EXECUTE p_sql;
      v_ok := false;
    EXCEPTION WHEN OTHERS THEN
      v_ok := (SQLSTATE = p_state AND SQLERRM LIKE p_like);
    END;
    RAISE EXCEPTION 'probe done' USING ERRCODE = 'R2P01';
  EXCEPTION WHEN SQLSTATE 'R2P01' THEN
    RETURN v_ok;
  END;
END;
$$;
-- True if running p_sql raises no error (its changes stay). An error undoes the statement, including a SET LOCAL ROLE in it.
CREATE FUNCTION pg_temp.works(p_sql text) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  RETURN true;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;
-- Value of a one-value query, read with a fresh snapshot (a plain subquery in the same statement would not see changes
-- made by pg_temp.works).
CREATE FUNCTION pg_temp.val(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  EXECUTE p_sql INTO v;
  RETURN v;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- Fixed ids: person n (0 = the actor), seller n (1 ACTIVE, 2 SUSPENDED).
CREATE FUNCTION pg_temp.p(n int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '22000000-0000-0000-0000-' || lpad(n::text, 12, '0') $$;
CREATE FUNCTION pg_temp.sl(n int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '22000000-0000-0000-5e11-' || lpad(n::text, 12, '0') $$;
CREATE FUNCTION pg_temp.rv(n int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '22000000-0000-0000-4e40-' || lpad(n::text, 12, '0') $$;
-- The first-party seller (there is exactly one; sellers_guard keeps it ACTIVE).
CREATE FUNCTION pg_temp.ess() RETURNS text LANGUAGE sql STABLE AS $$ SELECT id::text FROM public.sellers WHERE is_first_party $$;
-- Statement text that calls add_seller_user as service_role (positional arguments).
CREATE FUNCTION pg_temp.add(p_seller text, p_person int, p_role text DEFAULT 'MEMBER') RETURNS text LANGUAGE sql AS $$
  SELECT format('SET LOCAL ROLE service_role; SELECT public.add_seller_user(%L, %L, %L, %L); RESET ROLE',
                p_seller, pg_temp.p(p_person), p_role, pg_temp.p(0)) $$;
CREATE FUNCTION pg_temp.n_users(p_seller text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.val(format('SELECT count(*) FROM public.seller_users WHERE seller_id = %L', p_seller)) $$;

-- Fixtures: 6 people (0 = the actor), 2 sellers, 3 products.
INSERT INTO auth.users (id, email)
SELECT pg_temp.p(n)::uuid, 'r22db-' || n || '@example.invalid' FROM generate_series(0, 5) n;
INSERT INTO public.profiles (id, full_name, email)
SELECT pg_temp.p(n)::uuid, 'R22 test ' || n, 'r22db-' || n || '@example.invalid' FROM generate_series(0, 5) n
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.sellers (id, seller_code, legal_name, status) VALUES
  (pg_temp.sl(1)::uuid, 'R22A', 'R22 seller A', 'ACTIVE'),
  (pg_temp.sl(2)::uuid, 'R22S', 'R22 suspended seller', 'SUSPENDED');

-- ===== ess_products.taken_down_by_kind (R22DB-01 .. 03)
INSERT INTO r
SELECT 'R22DB-01 ess_products.taken_down_by_kind exists: text, optional, no default',
       CASE WHEN (SELECT count(*) FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'ess_products' AND column_name = 'taken_down_by_kind'
                     AND data_type = 'text' AND is_nullable = 'YES' AND column_default IS NULL) = 1
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R22DB-02 taken_down_by_kind accepts STAFF, SELLER and NULL and refuses anything else (23514)',
       CASE WHEN pg_temp.works($q$INSERT INTO public.ess_products (id, name, is_published, taken_down_by_kind) VALUES
                                    ('r22-p1', 'r22 test product 1', false, 'STAFF'),
                                    ('r22-p2', 'r22 test product 2', false, 'SELLER'),
                                    ('r22-p3', 'r22 test product 3', true, NULL)$q$)
             AND pg_temp.raises($q$UPDATE public.ess_products SET taken_down_by_kind = 'OTHER' WHERE id = 'r22-p3'$q$, '23514')
             AND pg_temp.raises($q$UPDATE public.ess_products SET taken_down_by_kind = 'staff' WHERE id = 'r22-p3'$q$, '23514')
             AND (SELECT count(*) FROM pg_constraint
                   WHERE conrelid = 'public.ess_products'::regclass AND contype = 'c'
                     AND pg_get_constraintdef(oid) LIKE '%taken_down_by_kind%') = 1
       THEN 'PASS' ELSE 'FAIL' END;

-- The real staging rows, as the prelude (the migration) left them: every hidden product STAFF, every shown one NULL. The
-- migration's backfill statement is then run once more on a hidden fixture product with no value: it gets STAFF, and the
-- SELLER fixture keeps SELLER.
INSERT INTO r
SELECT 'R22DB-03 backfill: every hidden product is STAFF, every shown one NULL; a second run fills only NULLs',
       CASE WHEN (SELECT count(*) FROM public.ess_products
                   WHERE id NOT LIKE 'r22-%' AND is_published = false AND taken_down_by_kind IS DISTINCT FROM 'STAFF') = 0
             AND (SELECT count(*) FROM public.ess_products
                   WHERE id NOT LIKE 'r22-%' AND is_published = true AND taken_down_by_kind IS NOT NULL) = 0
             AND pg_temp.works($q$INSERT INTO public.ess_products (id, name, is_published) VALUES ('r22-p4', 'r22 test product 4', false)$q$)
             AND pg_temp.works($q$UPDATE public.ess_products SET taken_down_by_kind = 'STAFF'
                                   WHERE is_published = false AND taken_down_by_kind IS NULL$q$)
             AND pg_temp.val($q$SELECT string_agg(id || '=' || coalesce(taken_down_by_kind, 'NULL'), ',' ORDER BY id)
                                  FROM public.ess_products WHERE id LIKE 'r22-%'$q$)
                 = 'r22-p1=STAFF,r22-p2=SELLER,r22-p3=NULL,r22-p4=STAFF'
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== add_seller_user (R22DB-04 .. 07)
INSERT INTO r
SELECT 'R22DB-04 add_seller_user refuses the first-party seller (P0001 SELLER_IS_FIRST_PARTY); nothing is added',
       CASE WHEN pg_temp.ess() IS NOT NULL
             AND pg_temp.raises(pg_temp.add(pg_temp.ess(), 1, 'OWNER'), 'P0001', 'SELLER_IS_FIRST_PARTY: ESS''s own seller cannot have seller users')
             AND pg_temp.raises(pg_temp.add(pg_temp.ess(), 1, 'MEMBER'), 'P0001', 'SELLER_IS_FIRST_PARTY:%')
             AND pg_temp.n_users(pg_temp.ess()) = '0'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R22DB-05 add_seller_user still adds an OWNER to an ordinary ACTIVE seller',
       CASE WHEN pg_temp.works(pg_temp.add(pg_temp.sl(1), 1, 'OWNER'))
             AND pg_temp.val(format($q$SELECT concat_ws('|', role, granted_by, must_change_password::text, (revoked_at IS NULL)::text)
                                        FROM public.seller_users WHERE seller_id = %L AND profile_id = %L$q$, pg_temp.sl(1), pg_temp.p(1)))
                 = 'OWNER|' || pg_temp.p(0) || '|true|true'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R22DB-06 add_seller_user is SECURITY DEFINER, owned by postgres, with search_path=""',
       CASE WHEN (SELECT count(*) FROM pg_proc f
                   WHERE f.oid = to_regprocedure('public.add_seller_user(uuid, uuid, text, uuid)')
                     AND f.prosecdef
                     AND f.proconfig = ARRAY['search_path=""']
                     AND pg_get_userbyid(f.proowner) = 'postgres') = 1
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R22DB-07 add_seller_user: EXECUTE for service_role only (not anon, authenticated or PUBLIC)',
       CASE WHEN (SELECT count(*) FROM pg_proc f
                   WHERE f.oid = to_regprocedure('public.add_seller_user(uuid, uuid, text, uuid)')
                     AND has_function_privilege('service_role', f.oid, 'EXECUTE')
                     AND NOT has_function_privilege('anon', f.oid, 'EXECUTE')
                     AND NOT has_function_privilege('authenticated', f.oid, 'EXECUTE')
                     AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) a WHERE a.grantee = 0)) = 1
             AND pg_temp.raises(format('SET LOCAL ROLE anon; SELECT public.add_seller_user(%L, %L, %L, %L)',
                                       pg_temp.sl(1), pg_temp.p(2), 'MEMBER', pg_temp.p(0)), '42501')
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== An old R2.1 caller still works (R22DB-08 .. 10)
INSERT INTO r
SELECT 'R22DB-08 the R2.1 refusals are unchanged: SELLER_NOT_ACTIVE, INVALID_ROLE, UNKNOWN_ACTOR, PERSON_IS_SELLER_USER',
       CASE WHEN pg_temp.raises(pg_temp.add(pg_temp.sl(2), 2), 'P0001', 'SELLER_NOT_ACTIVE: the seller is SUSPENDED')
             AND pg_temp.raises(pg_temp.add(pg_temp.sl(1), 2, 'BOSS'), '22023', 'INVALID_ROLE:%')
             AND pg_temp.raises(format('SET LOCAL ROLE service_role; SELECT public.add_seller_user(%L, %L, %L, %L)',
                                       pg_temp.sl(1), pg_temp.p(2), 'MEMBER', '22000000-0000-0000-0000-0000000000ff'), '22023', 'UNKNOWN_ACTOR:%')
             AND pg_temp.raises(pg_temp.add(pg_temp.sl(1), 1), 'P0001', 'PERSON_IS_SELLER_USER:%')
       THEN 'PASS' ELSE 'FAIL' END;

-- The R2.1 API calls it through PostgREST with named arguments and reads the returned seller_users row.
INSERT INTO r
SELECT 'R22DB-09 one add_seller_user only; the R2.1 named-argument call still returns the new seller_users row',
       CASE WHEN (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'add_seller_user') = 1
             AND pg_temp.val(format($q$SELECT concat_ws('|', a.seller_id, a.profile_id, a.role, a.must_change_password::text, (a.revoked_at IS NULL)::text)
                                         FROM public.add_seller_user(p_seller => %L, p_profile => %L, p_role => 'MEMBER', p_actor => %L) a$q$,
                                     pg_temp.sl(1), pg_temp.p(3), pg_temp.p(0)))
                 = pg_temp.sl(1) || '|' || pg_temp.p(3) || '|MEMBER|true|true'
             AND pg_temp.n_users(pg_temp.sl(1)) = '2'
       THEN 'PASS' ELSE 'FAIL' END;

-- The R2.1 API takes a product down and puts it back by writing is_published only; it never names the new column.
INSERT INTO r
SELECT 'R22DB-10 R2.1 product writes that do not name the column still work (insert gives NULL; is_published updates)',
       CASE WHEN pg_temp.works($q$INSERT INTO public.ess_products (id, name) VALUES ('r22-p5', 'r22 test product 5')$q$)
             AND pg_temp.works($q$SET LOCAL ROLE service_role; UPDATE public.ess_products SET is_published = false WHERE id = 'r22-p5'; RESET ROLE$q$)
             AND pg_temp.val($q$SELECT concat_ws('|', is_published::text, coalesce(taken_down_by_kind, 'NULL')) FROM public.ess_products WHERE id = 'r22-p5'$q$)
                 = 'false|NULL'
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== Open change drafts on a backfilled product (R22DB-11)
-- The migration's two statements, on three fixture products: r22-c1 has a draft whose base matches, r22-c2 one that is already
-- stale, r22-c3 is shown. The real trigger moves updated_at on c1 and c2; the real approve function then takes c1 and refuses c2.
CREATE FUNCTION pg_temp.approve(n int) RETURNS text LANGUAGE sql AS $$
  SELECT format('SET LOCAL ROLE service_role; SELECT public.approve_ess_product_revision(%L, %L, (SELECT updated_at FROM public.ess_product_revisions WHERE id = %L)); RESET ROLE',
                pg_temp.rv(n), pg_temp.p(0), pg_temp.rv(n)) $$;
INSERT INTO public.ess_products (id, name, seller_id, is_published, price, updated_at)
SELECT 'r22-c' || n, 'r22 change test ' || n, pg_temp.sl(1)::uuid, n = 3, 40000, '2026-12-01 10:00:00.123456+00' FROM generate_series(1, 3) n;
INSERT INTO public.ess_product_revisions (id, product_id, seller_id, kind, payload, status, base_updated_at, created_by)
SELECT pg_temp.rv(n)::uuid, 'r22-c' || n, pg_temp.sl(1)::uuid, 'CHANGE', '{"price": 39000}', 'SUBMITTED',
       CASE WHEN n = 2 THEN '2026-11-30 10:00:00.123456+00' ELSE '2026-12-01 10:00:00.123456+00' END::timestamptz, pg_temp.p(0)::uuid
  FROM generate_series(1, 3) n;

INSERT INTO r
SELECT 'R22DB-11 the backfill keeps a matching change draft approvable; a stale one stays refused; a shown product is untouched',
       CASE WHEN pg_temp.works($q$UPDATE public.ess_product_revisions r
                                     SET base_updated_at = now()
                                    FROM public.ess_products p
                                   WHERE p.id = r.product_id
                                     AND p.is_published = false AND p.taken_down_by_kind IS NULL
                                     AND r.kind = 'CHANGE' AND r.status IN ('DRAFT', 'SUBMITTED')
                                     AND r.base_updated_at = p.updated_at AND p.id LIKE 'r22-c%'$q$)
             AND pg_temp.works($q$UPDATE public.ess_products SET taken_down_by_kind = 'STAFF'
                                   WHERE is_published = false AND taken_down_by_kind IS NULL AND id LIKE 'r22-c%'$q$)
             AND pg_temp.val($q$SELECT string_agg(concat_ws('|', p.id, (p.updated_at = now())::text, (r.base_updated_at = p.updated_at)::text), ',' ORDER BY p.id)
                                  FROM public.ess_products p JOIN public.ess_product_revisions r ON r.product_id = p.id WHERE p.id LIKE 'r22-c%'$q$)
                 = 'r22-c1|true|true,r22-c2|true|false,r22-c3|false|true'
             AND pg_temp.works(pg_temp.approve(1))
             AND pg_temp.raises(pg_temp.approve(2), 'P0001', 'LIVE_CHANGED:%')
             AND pg_temp.works(pg_temp.approve(3))
             AND pg_temp.val($q$SELECT string_agg(id || '=' || price::text, ',' ORDER BY id) FROM public.ess_products WHERE id LIKE 'r22-c%'$q$)
                 = 'r22-c1=39000.00,r22-c2=40000.00,r22-c3=39000.00'
       THEN 'PASS' ELSE 'FAIL' END;

SELECT test, result FROM r ORDER BY test;
ROLLBACK;
