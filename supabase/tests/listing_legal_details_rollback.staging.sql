-- STAGING ONLY (eqhnaarawjbnjikajfpz). Never run on live. Everything is rolled back, the migration and the rollback included.
-- Checks supabase/rollback/20261215_listing_legal_details_rollback.sql: after the migration and then the rollback (run TWICE,
-- to prove a second run is harmless), the database is exactly as it was before the migration.
--   LLR-01 the snapshot was taken on the R1 state (no new column, the 21-field function)
--   LLR-02 the three columns and their checks are gone: ess_products columns and constraints equal the snapshot
--   LLR-03 approve_ess_product_revision is back: same source (md5, line endings ignored), same SECURITY INVOKER,
--          search_path, grants (service_role only), return type and arguments as before the migration; 21 fields
--   LLR-04 it behaves like R1: a payload with manufacturerName is refused INVALID_PAYLOAD; a 21-field NEW is approved
--   LLR-05 the R1 objects the rollback must not touch are still there (ess_product_revisions, reject, submit_web_intake)
-- The runner runs the preludes INSIDE this test's transaction (after BEGIN), in this order: the snapshot, the migration,
-- the rollback body twice (--prelude-body drops the rollback's own BEGIN; and COMMIT;). The final ROLLBACK undoes all of it:
--   node server/scripts/run-staging-sql-test.cjs --prelude supabase/tests/listing_legal_details_rollback.snapshot.sql
--     --prelude supabase/migrations/20261215000000_listing_legal_details.sql
--     --prelude-body supabase/rollback/20261215_listing_legal_details_rollback.sql
--     --prelude-body supabase/rollback/20261215_listing_legal_details_rollback.sql
--     supabase/tests/listing_legal_details_rollback.staging.sql
-- The guard (refuses and changes nothing when data would be lost) is proven by a run that is EXPECTED TO FAIL with
-- "rollback refused: it would lose data: 1 product(s) hold ess_products.manufacturer_name; 1 DRAFT/SUBMITTED revision(s)
-- have the payload key consumerCare; ...": the same command with
--     --prelude supabase/tests/listing_legal_details_rollback_guard.fixture.sql
-- added after the migration prelude.
-- Output: rows (test, result PASS / FAIL). The runner fails on any FAIL or SKIP, or if the row count differs from the line below.
-- expect-rows: 5

BEGIN;
CREATE TEMP TABLE r (test text, result text);
GRANT ALL ON r TO anon, authenticated, service_role;

-- True if running p_sql raises an error with SQLSTATE p_state (and, if given, a message matching p_like). Isolated.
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
    RAISE EXCEPTION 'probe done' USING ERRCODE = 'R9P01';
  EXCEPTION WHEN SQLSTATE 'R9P01' THEN
    RETURN v_ok;
  END;
END;
$$;
CREATE FUNCTION pg_temp.val(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  EXECUTE p_sql INTO v;
  RETURN v;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;
CREATE FUNCTION pg_temp.actor() RETURNS text LANGUAGE sql AS $$ SELECT id::text FROM public.profiles ORDER BY id LIMIT 1 $$;
-- A SUBMITTED NEW revision for p_product; then the text of its approve call.
CREATE FUNCTION pg_temp.newrev(p_product text, p_payload text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_id text; v_ts text;
BEGIN
  EXECUTE format($f$INSERT INTO public.ess_product_revisions (product_id, seller_id, kind, payload, status, created_by, submitted_at, submitted_by)
                    VALUES (%L, '00000000-0000-0000-0000-0000000009c1', 'NEW', %L::jsonb, 'SUBMITTED', %L, now(), %L) RETURNING id::text, updated_at::text$f$,
                 p_product, p_payload, pg_temp.actor(), pg_temp.actor())
    INTO v_id, v_ts;
  RETURN format($f$SELECT public.approve_ess_product_revision(%L, %L, %L)::text$f$, v_id, pg_temp.actor(), v_ts);
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;
CREATE FUNCTION pg_temp.svc(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  SET LOCAL ROLE service_role;
  EXECUTE p_sql INTO v;
  RESET ROLE;
  RETURN v;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;
INSERT INTO public.sellers (id, seller_code, legal_name, status)
VALUES ('00000000-0000-0000-0000-0000000009c1', 'R9RB', 'R9 rollback test seller', 'ACTIVE');

-- LLR-01: the snapshot is the R1 state
INSERT INTO r
SELECT 'LLR-01 before the migration: no manufacturer/consumer-care column, the 21-field approve function',
       CASE WHEN (SELECT count(*) FROM lld_before) = 1
             AND (SELECT cols NOT LIKE '%manufacturer%' AND cols NOT LIKE '%consumer_care%' AND fn_src IS NOT NULL AND fn_meta IS NOT NULL FROM lld_before)
       THEN 'PASS' ELSE 'FAIL' END;

-- LLR-02: columns and checks back to the snapshot
INSERT INTO r
SELECT 'LLR-02 manufacturer_name, manufacturer_address, consumer_care and their checks are gone; columns and constraints equal the snapshot',
       CASE WHEN (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ess_products'
                   AND column_name IN ('manufacturer_name', 'manufacturer_address', 'consumer_care')) = 0
             AND (SELECT string_agg(column_name || ':' || data_type || ':' || is_nullable, ',' ORDER BY ordinal_position)
                    FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ess_products') = (SELECT cols FROM lld_before)
             AND (SELECT string_agg(conname || ':' || pg_get_constraintdef(oid), ',' ORDER BY conname)
                    FROM pg_constraint WHERE conrelid = 'public.ess_products'::regclass) IS NOT DISTINCT FROM (SELECT cons FROM lld_before)
       THEN 'PASS' ELSE 'FAIL' END;

-- LLR-03: the function is exactly the R1 one again
INSERT INTO r
SELECT 'LLR-03 approve_ess_product_revision equals the pre-migration function (source, INVOKER, search_path, grants); 21 fields; service_role only',
       CASE WHEN (SELECT count(*) FROM pg_proc p
                   WHERE p.oid = to_regprocedure('public.approve_ess_product_revision(uuid, uuid, timestamptz)')
                     AND md5(replace(p.prosrc, E'\r', '')) = (SELECT fn_src FROM lld_before)
                     AND concat_ws('|', p.prosecdef, p.proconfig::text, p.proacl::text, p.prorettype::regtype::text, pg_get_function_identity_arguments(p.oid))
                         = (SELECT fn_meta FROM lld_before)
                     AND NOT p.prosecdef
                     AND p.proconfig = ARRAY['search_path=""']
                     AND p.prosrc LIKE '%The 21 listing fields%'
                     AND p.prosrc NOT LIKE '%manufacturer%'
                     AND p.prosrc NOT LIKE '%consumerCare%'
                     AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
                     AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
                     AND has_function_privilege('service_role', p.oid, 'EXECUTE')
                     AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0)) = 1
       THEN 'PASS' ELSE 'FAIL' END;

-- LLR-04: R1 behaviour
INSERT INTO r
SELECT 'LLR-04 after the rollback a payload with manufacturerName is refused INVALID_PAYLOAD; a 21-field NEW is approved',
       CASE WHEN pg_temp.raises('SET LOCAL ROLE service_role; ' || pg_temp.newrev('r9-rb-1', '{"name": "R9 rb", "price": 100, "manufacturerName": "x"}'),
                                'P0001', 'INVALID_PAYLOAD: not a listing field: manufacturerName')
             AND pg_temp.svc(pg_temp.newrev('r9-rb-2', '{"name": "R9 rb 2", "price": 100, "mrp": 120, "starRating": "5", "countryOfOrigin": "India"}'))::jsonb
                 = '{"productId": "r9-rb-2", "kind": "NEW"}'
             AND pg_temp.val($q$SELECT concat_ws('|', name, price, mrp, star_rating, country_of_origin) FROM public.ess_products WHERE id = 'r9-rb-2'$q$)
                 = 'R9 rb 2|100.00|120.00|5|India'
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id = 'r9-rb-1'$q$) = '0'
       THEN 'PASS' ELSE 'FAIL' END;

-- LLR-05: R1 objects untouched
INSERT INTO r
SELECT 'LLR-05 ess_product_revisions, reject_ess_product_revision and submit_web_intake are still there',
       CASE WHEN to_regclass('public.ess_product_revisions') IS NOT NULL
             AND to_regprocedure('public.reject_ess_product_revision(uuid, uuid, text, timestamptz)') IS NOT NULL
             AND to_regprocedure('public.submit_web_intake(jsonb, jsonb, uuid, text)') IS NOT NULL
       THEN 'PASS' ELSE 'FAIL' END;

SELECT test, result FROM r ORDER BY test;
ROLLBACK;
