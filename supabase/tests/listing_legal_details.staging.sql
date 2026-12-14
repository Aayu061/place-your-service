-- STAGING ONLY (eqhnaarawjbnjikajfpz). Never run on live. Everything is rolled back, the migration included.
-- Checks migration 20261215000000_listing_legal_details.sql (S14 R1 PR 9, AC listing legal details): the three columns
-- manufacturer_name, manufacturer_address, consumer_care on ess_products, and approve_ess_product_revision with 24 fields.
--   LLD-01 the columns exist (text) with their length checks (200 / 500 / 300; NULL allowed)
--   LLD-02 approving a NEW revision with all 24 keys writes every field, the three new ones included
--   LLD-03 approving a CHANGE revision writes the three new keys and keeps their old values in before (null clears)
--   LLD-04 an unknown key is still refused INVALID_PAYLOAD; an over-long value is refused by the table; nothing half-done
--   LLD-05 EXECUTE is still service_role only (anon, authenticated, PUBLIC hold nothing)
--   LLD-06 the function is still SECURITY INVOKER with an empty search_path and no dynamic SQL
-- All approve calls are made as service_role. Every row the test creates is undone by the final ROLLBACK.
--
-- The migration is not on staging: the runner runs it INSIDE this test's transaction (after BEGIN), so the final
-- ROLLBACK undoes it as well:
--   node server/scripts/run-staging-sql-test.cjs --prelude supabase/migrations/20261215000000_listing_legal_details.sql supabase/tests/listing_legal_details.staging.sql
-- Output: rows (test, result PASS / FAIL). The runner fails on any FAIL or SKIP, or if the row count differs from the line below.
-- expect-rows: 6

BEGIN;
CREATE TEMP TABLE r (test text, result text);
GRANT ALL ON r TO anon, authenticated, service_role;

-- True if running p_sql raises an error with SQLSTATE p_state (and, if given, a message matching p_like).
-- Isolated: whatever p_sql did is always rolled back. p_sql may start with SET LOCAL ROLE ...; (undone with the rest).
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
-- True if running p_sql raises no error (its effects are kept).
CREATE FUNCTION pg_temp.works(p_sql text) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  RETURN true;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;
-- Value of a one-value query, read with a fresh snapshot; NULL if it raised (e.g. a column that does not exist yet).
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

-- Test seller (ACTIVE) and two live products. The fixtures do not name the new columns, so a run without the migration
-- reports FAIL rows instead of stopping.
INSERT INTO public.sellers (id, seller_code, legal_name, status)
VALUES ('00000000-0000-0000-0000-0000000009a1', 'R9TEST', 'R9 test seller', 'ACTIVE');
INSERT INTO public.ess_products (id, name, seller_id, price, price_display, mrp, model_number, description, created_at, updated_at)
VALUES ('r9-p03', 'r9 test product', '00000000-0000-0000-0000-0000000009a1', 31490, '₹31,490', 40000, 'M1', 'as live', '2020-01-01', '2020-01-01'),
       ('r9-p01', 'r9 check product', '00000000-0000-0000-0000-0000000009a1', 100, '₹100', 100, 'M1', 'as live', '2020-01-01', '2020-01-01');

-- A SUBMITTED revision (a CHANGE is based on the product's current updated_at); returns its id, or NULL if it could not be made.
CREATE FUNCTION pg_temp.rev(p_product text, p_kind text, p_payload text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  EXECUTE format($f$INSERT INTO public.ess_product_revisions (product_id, seller_id, kind, payload, status, base_updated_at, created_by, submitted_at, submitted_by)
                    VALUES (%L, '00000000-0000-0000-0000-0000000009a1', %L, %L::jsonb, 'SUBMITTED', %L, %L, now(), %L) RETURNING id::text$f$,
                 p_product, p_kind, p_payload,
                 CASE WHEN p_kind = 'CHANGE' THEN pg_temp.val(format('SELECT updated_at::text FROM public.ess_products WHERE id = %L', p_product)) END,
                 pg_temp.actor(), pg_temp.actor())
    INTO v;
  RETURN v;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;
-- The open revision of a product (else any), and the text of an approve call for it with its current updated_at.
CREATE FUNCTION pg_temp.rid(p_product text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.val(format($f$SELECT id::text FROM public.ess_product_revisions WHERE product_id = %L
                               ORDER BY (status IN ('DRAFT', 'SUBMITTED')) DESC, id LIMIT 1$f$, p_product))
$$;
CREATE FUNCTION pg_temp.ap(p_product text) RETURNS text LANGUAGE sql AS $$
  SELECT format($f$SELECT public.approve_ess_product_revision(%L, %L, %L)::text$f$,
                pg_temp.rid(p_product), pg_temp.actor(),
                pg_temp.val(format($g$SELECT updated_at::text FROM public.ess_product_revisions WHERE id = %L$g$, pg_temp.rid(p_product))))
$$;
-- Runs p_sql as service_role and returns its value; NULL if it raised (then everything it did is rolled back).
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
-- raises(), run as service_role: an approve refusal is SQLSTATE P0001 with the message prefix 'CODE: '.
CREATE FUNCTION pg_temp.refused(p_sql text, p_code text) RETURNS boolean LANGUAGE sql AS $$
  SELECT pg_temp.raises('SET LOCAL ROLE service_role; ' || p_sql, 'P0001', p_code || ':%')
$$;

-- LLD-01: the three columns, text, nullable, with their length checks
INSERT INTO r
SELECT 'LLD-01 manufacturer_name (200), manufacturer_address (500), consumer_care (300): nullable text columns; over-long refused',
       CASE WHEN (SELECT count(*) FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'ess_products' AND data_type = 'text' AND is_nullable = 'YES'
                     AND column_name IN ('manufacturer_name', 'manufacturer_address', 'consumer_care')) = 3
             AND pg_temp.works($q$UPDATE public.ess_products SET manufacturer_name = repeat('n', 200), manufacturer_address = repeat('a', 500),
                                     consumer_care = repeat('c', 300) WHERE id = 'r9-p01'$q$)
             AND pg_temp.val($q$SELECT concat_ws('|', length(manufacturer_name), length(manufacturer_address), length(consumer_care))
                                FROM public.ess_products WHERE id = 'r9-p01'$q$) = '200|500|300'
             AND pg_temp.raises($q$UPDATE public.ess_products SET manufacturer_name = repeat('n', 201) WHERE id = 'r9-p01'$q$, '23514')
             AND pg_temp.raises($q$UPDATE public.ess_products SET manufacturer_address = repeat('a', 501) WHERE id = 'r9-p01'$q$, '23514')
             AND pg_temp.raises($q$UPDATE public.ess_products SET consumer_care = repeat('c', 301) WHERE id = 'r9-p01'$q$, '23514')
             AND pg_temp.works($q$UPDATE public.ess_products SET manufacturer_name = NULL, manufacturer_address = NULL, consumer_care = NULL WHERE id = 'r9-p01'$q$)
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id = 'r9-p01' AND manufacturer_name IS NULL
                                AND manufacturer_address IS NULL AND consumer_care IS NULL$q$) = '1'
       THEN 'PASS' ELSE 'FAIL' END;

-- LLD-02: NEW with all 24 keys
INSERT INTO r
SELECT 'LLD-02 approving a NEW revision with all 24 keys writes every field, manufacturer/importer and consumer care included',
       CASE WHEN pg_temp.rev('r9-p02', 'NEW', '{"name": "R9 test AC", "category": "new_ac", "brand": "Testbrand", "modelNumber": "T-1", "tonnage": "1.5",
                  "starRating": "5", "price": 31490, "mrp": 35000, "isCustomQuote": false, "description": "d", "coolingCapacity": "5 kW",
                  "powerConsumption": "1 kW", "refrigerant": "R32", "noiseLevel": "30 dB", "dimensions": "1x1", "keyFeatures": ["quiet", "fast"],
                  "imageUrl": "https://example.com/a.jpg", "warranty": "1 year", "countryOfOrigin": "India", "spaceType": "bedroom", "idealFor": "rooms",
                  "manufacturerName": "Test Mfg Ltd", "manufacturerAddress": "1 Test Road, Pune 411001", "consumerCare": "1800-000-000 / care@example.com"}') IS NOT NULL
             AND pg_temp.svc(pg_temp.ap('r9-p02'))::jsonb = '{"productId": "r9-p02", "kind": "NEW"}'
             AND pg_temp.val($q$SELECT concat_ws('|', name, category, brand, model_number, tonnage, star_rating, price, mrp, is_custom_quote, description,
                                  cooling_capacity, power_consumption, refrigerant, noise_level, dimensions, key_features, image_url, warranty,
                                  country_of_origin, space_type, ideal_for, manufacturer_name, manufacturer_address, consumer_care, price_display, seller_id)
                                FROM public.ess_products WHERE id = 'r9-p02'$q$)
                 = 'R9 test AC|new_ac|Testbrand|T-1|1.5|5|31490.00|35000.00|f|d|5 kW|1 kW|R32|30 dB|1x1|{quiet,fast}|https://example.com/a.jpg|1 year|India|bedroom|rooms'
                   || '|Test Mfg Ltd|1 Test Road, Pune 411001|1800-000-000 / care@example.com|₹31,490|00000000-0000-0000-0000-0000000009a1'
             AND pg_temp.val(format($f$SELECT concat_ws('|', status, before) FROM public.ess_product_revisions WHERE id = %L$f$, pg_temp.rid('r9-p02'))) = 'APPROVED|{}'
       THEN 'PASS' ELSE 'FAIL' END;

-- LLD-03: CHANGE writes the three keys; before holds their old values (payload shape); a null clears a value
INSERT INTO r
SELECT 'LLD-03 approving a CHANGE revision writes the three keys and keeps their old values in before; null clears',
       CASE WHEN pg_temp.works($q$UPDATE public.ess_products SET manufacturer_name = 'Old Mfg', manufacturer_address = 'Old address', consumer_care = 'old@example.com'
                                  WHERE id = 'r9-p03'$q$)
             AND pg_temp.rev('r9-p03', 'CHANGE', '{"manufacturerName": "New Importer Pvt Ltd", "manufacturerAddress": "2 New Street, Delhi 110001", "consumerCare": "care@new.example"}') IS NOT NULL
             AND pg_temp.svc(pg_temp.ap('r9-p03'))::jsonb = '{"productId": "r9-p03", "kind": "CHANGE"}'
             AND pg_temp.val($q$SELECT concat_ws('|', manufacturer_name, manufacturer_address, consumer_care, name, price, model_number, description)
                                FROM public.ess_products WHERE id = 'r9-p03'$q$)
                 = 'New Importer Pvt Ltd|2 New Street, Delhi 110001|care@new.example|r9 test product|31490.00|M1|as live'
             AND pg_temp.val(format($f$SELECT before = '{"manufacturerName": "Old Mfg", "manufacturerAddress": "Old address", "consumerCare": "old@example.com"}'::jsonb
                                         FROM public.ess_product_revisions WHERE id = %L$f$, pg_temp.rid('r9-p03'))) = 'true'
             -- a second CHANGE (based on the product as it is now) that clears consumer care
             AND pg_temp.rev('r9-p03', 'CHANGE', '{"consumerCare": null}') IS NOT NULL
             AND pg_temp.svc(pg_temp.ap('r9-p03')) IS NOT NULL
             AND pg_temp.val($q$SELECT concat_ws('|', manufacturer_name, coalesce(consumer_care, 'null')) FROM public.ess_products WHERE id = 'r9-p03'$q$)
                 = 'New Importer Pvt Ltd|null'
             AND pg_temp.val($q$SELECT before::text FROM public.ess_product_revisions
                                WHERE product_id = 'r9-p03' AND payload = '{"consumerCare": null}' AND status = 'APPROVED'$q$) = '{"consumerCare": "care@new.example"}'
       THEN 'PASS' ELSE 'FAIL' END;

-- LLD-04: unknown keys are still refused; an over-long new field is refused by the table; nothing half-done
INSERT INTO r
SELECT 'LLD-04 an unknown key (e.g. manufacturer_name, manufacturer) is still INVALID_PAYLOAD; an over-long value is refused (23514); no product made',
       CASE WHEN pg_temp.rev('r9-p04a', 'NEW', '{"name": "R9 unknown", "price": 100, "manufacturer_name": "snake case"}') IS NOT NULL
             AND pg_temp.refused(pg_temp.ap('r9-p04a'), 'INVALID_PAYLOAD')
             AND pg_temp.rev('r9-p04b', 'NEW', '{"name": "R9 unknown 2", "price": 100, "manufacturerName": "ok", "manufacturer": "x"}') IS NOT NULL
             AND pg_temp.raises('SET LOCAL ROLE service_role; ' || pg_temp.ap('r9-p04b'), 'P0001', 'INVALID_PAYLOAD: not a listing field: manufacturer')
             AND pg_temp.rev('r9-p04c', 'NEW', format('{"name": "R9 long", "price": 100, "consumerCare": "%s"}', repeat('c', 301))) IS NOT NULL
             AND pg_temp.raises('SET LOCAL ROLE service_role; ' || pg_temp.ap('r9-p04c'), '23514')
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id IN ('r9-p04a', 'r9-p04b', 'r9-p04c')$q$) = '0'
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_product_revisions WHERE product_id IN ('r9-p04a', 'r9-p04b', 'r9-p04c') AND status = 'SUBMITTED'$q$) = '3'
       THEN 'PASS' ELSE 'FAIL' END;

-- LLD-05: EXECUTE for service_role only
INSERT INTO r
SELECT 'LLD-05 anon, authenticated and PUBLIC cannot execute approve_ess_product_revision; service_role can',
       CASE WHEN (SELECT count(*) FROM pg_proc p
                   WHERE p.oid = to_regprocedure('public.approve_ess_product_revision(uuid, uuid, timestamptz)')
                     AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
                     AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
                     AND has_function_privilege('service_role', p.oid, 'EXECUTE')
                     AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0)) = 1
             AND pg_temp.rev('r9-p05', 'NEW', '{"name": "R9 anon", "price": 100}') IS NOT NULL
             AND pg_temp.raises('SET LOCAL ROLE anon; ' || pg_temp.ap('r9-p05'), '42501')
             AND pg_temp.raises('SET LOCAL ROLE authenticated; ' || pg_temp.ap('r9-p05'), '42501')
       THEN 'PASS' ELSE 'FAIL' END;

-- LLD-06: SECURITY INVOKER, empty search_path, no dynamic SQL, and the 24-field list is the one installed
INSERT INTO r
SELECT 'LLD-06 approve_ess_product_revision is SECURITY INVOKER, search_path "", no EXECUTE, and lists the 24 fields',
       CASE WHEN (SELECT count(*) FROM pg_proc p
                   WHERE p.oid = to_regprocedure('public.approve_ess_product_revision(uuid, uuid, timestamptz)')
                     AND NOT p.prosecdef
                     AND p.proconfig = ARRAY['search_path=""']
                     AND p.prorettype = 'jsonb'::regtype
                     AND p.prosrc NOT ILIKE '%EXECUTE%'
                     AND p.prosrc LIKE '%The 24 listing fields%'
                     AND p.prosrc LIKE '%"manufacturerName": "manufacturer_name"%'
                     AND p.prosrc LIKE '%"manufacturerAddress": "manufacturer_address"%'
                     AND p.prosrc LIKE '%"consumerCare": "consumer_care"%') = 1
       THEN 'PASS' ELSE 'FAIL' END;

SELECT test, result FROM r ORDER BY test;
ROLLBACK;
