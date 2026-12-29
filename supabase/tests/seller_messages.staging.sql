-- STAGING ONLY (eqhnaarawjbnjikajfpz). Never run on live. Everything is rolled back.
-- Checks migration 20261220000000_seller_messages.sql (S14 R2.4 Task 1). Needs R2.2 (20261219000000) already on staging.
--   R24DB-01 .. 04  the two tables: RLS without a policy, grants of service_role, nothing for anon / authenticated / PUBLIC
--   R24DB-05 .. 06  the functions: owner, search_path, SECURITY DEFINER / INVOKER, EXECUTE
--   R24DB-07 .. 10  each trigger once: listing (approve and reject), enquiry, status, change request
--   R24DB-11 .. 12  apply_seller_change_request refuses a changed seller, a key that is not allowed and a decided request; request rules
--   R24DB-13        the customer_removed pair and the activity index
-- The people, sellers, products and enquiry are fixture rows (made here, as postgres, and undone by the final ROLLBACK). The
-- business actions run as service_role (the API's role).
--
-- Run: node server/scripts/run-staging-sql-test.cjs supabase/tests/seller_messages.staging.sql --prelude supabase/migrations/20261220000000_seller_messages.sql
-- Output: rows (test, result PASS / FAIL). The runner fails on any FAIL or SKIP, or if the row count differs from the line below.
-- expect-rows: 13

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
-- True if running p_sql as service_role raises no error (its changes stay). An error undoes the statement and the role change.
CREATE FUNCTION pg_temp.api(p_sql text) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'SET LOCAL ROLE service_role; ' || p_sql || '; RESET ROLE';
  RETURN true;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;
-- Value of a one-value query, read with a fresh snapshot (a plain subquery in the same statement would not see changes
-- made by pg_temp.api).
CREATE FUNCTION pg_temp.val(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  EXECUTE p_sql INTO v;
  RETURN v;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- Fixed ids: person n (0 = ESS staff, 1 = seller owner), seller n, revision n, enquiry, change request n.
CREATE FUNCTION pg_temp.p(n int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '24000000-0000-0000-0000-' || lpad(n::text, 12, '0') $$;
CREATE FUNCTION pg_temp.sl(n int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '24000000-0000-0000-5e11-' || lpad(n::text, 12, '0') $$;
CREATE FUNCTION pg_temp.rv(n int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '24000000-0000-0000-4e40-' || lpad(n::text, 12, '0') $$;
CREATE FUNCTION pg_temp.intake() RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '24000000-0000-0000-1417-000000000001' $$;
CREATE FUNCTION pg_temp.cr(n int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '24000000-0000-0000-c4a9-' || lpad(n::text, 12, '0') $$;
-- The messages of the fixture sellers whose key starts with p_prefix, as seller|kind|subject|note, in key order.
CREATE FUNCTION pg_temp.msgs(p_prefix text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.val(format($q$SELECT string_agg(concat_ws('|', right(seller_id::text, 1), kind, coalesce(subject, '-'), coalesce(note, '-')), ',' ORDER BY source_key, created_at)
                                 FROM public.seller_notifications WHERE seller_id::text LIKE '24000000-%%' AND source_key LIKE %L$q$, p_prefix || '%')) $$;
CREATE FUNCTION pg_temp.apply(n int, p_updates text, p_at text) RETURNS text LANGUAGE sql AS $$
  SELECT format('SELECT public.apply_seller_change_request(%L, %L, %s, %L)', pg_temp.cr(n), pg_temp.p(0), p_at, p_updates) $$;
CREATE FUNCTION pg_temp.seller_at() RETURNS text LANGUAGE sql AS $$
  SELECT format('(SELECT updated_at FROM public.sellers WHERE id = %L)', pg_temp.sl(1)) $$;

INSERT INTO auth.users (id, email) SELECT pg_temp.p(n)::uuid, 'r24db-' || n || '@example.invalid' FROM generate_series(0, 1) n;
INSERT INTO public.profiles (id, full_name, email)
SELECT pg_temp.p(n)::uuid, 'R24 test ' || n, 'r24db-' || n || '@example.invalid' FROM generate_series(0, 1) n
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.sellers (id, seller_code, legal_name, status) VALUES
  (pg_temp.sl(1)::uuid, 'R24A', 'R24 seller A', 'ACTIVE'),
  (pg_temp.sl(2)::uuid, 'R24B', 'R24 seller B', 'ACTIVE');
INSERT INTO public.ess_product_revisions (id, product_id, seller_id, kind, payload, status, author_kind, created_by) VALUES
  (pg_temp.rv(1)::uuid, 'r24-p1', pg_temp.sl(1)::uuid, 'NEW', jsonb_build_object('name', repeat('n', 2000), 'price', 40000), 'SUBMITTED', 'SELLER', pg_temp.p(1)::uuid),
  (pg_temp.rv(2)::uuid, 'r24-p2', pg_temp.sl(1)::uuid, 'NEW', '{"name": "R24 AC", "price": 40000}', 'SUBMITTED', 'SELLER', pg_temp.p(1)::uuid);
INSERT INTO public.web_intakes (id, kind, contact_name, contact_phone, consent_privacy)
VALUES (pg_temp.intake()::uuid, 'BASKET', 'r24 test customer', '9999999999', true);
INSERT INTO public.web_intake_items (intake_id, line_no, item_type, seller_id, item_name)
SELECT pg_temp.intake()::uuid, n, 'PRODUCT', pg_temp.sl(CASE WHEN n = 3 THEN 2 ELSE 1 END)::uuid, 'r24 test item ' || n FROM generate_series(1, 3) n;
INSERT INTO public.seller_change_requests (id, seller_id, requested_by, payload, base)
VALUES (pg_temp.cr(1)::uuid, pg_temp.sl(1)::uuid, pg_temp.p(1)::uuid, '{"phone": "9000000002"}', '{"phone": null}'),
       (pg_temp.cr(2)::uuid, pg_temp.sl(2)::uuid, pg_temp.p(1)::uuid, '{"phone": "9000000003"}', '{"phone": null}');

-- ===== Tables (R24DB-01 .. 04)
INSERT INTO r
SELECT 'R24DB-01 both tables: RLS on, no policy',
       CASE WHEN (SELECT count(*) FROM pg_class WHERE relrowsecurity
                     AND oid IN ('public.seller_notifications'::regclass, 'public.seller_change_requests'::regclass)) = 2
             AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('seller_notifications', 'seller_change_requests'))
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R24DB-02 both tables: anon, authenticated and PUBLIC have no privilege, on the table or a column',
       CASE WHEN NOT EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
                              WHERE c.oid IN ('public.seller_notifications'::regclass, 'public.seller_change_requests'::regclass)
                                AND a.grantee IN (0, 'anon'::regrole, 'authenticated'::regrole))
             AND NOT EXISTS (SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) a
                              WHERE t.attrelid IN ('public.seller_notifications'::regclass, 'public.seller_change_requests'::regclass)
                                AND a.grantee IN (0, 'anon'::regrole, 'authenticated'::regrole))
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R24DB-03 service_role: SELECT and INSERT on both tables, UPDATE only on the read / decision columns',
       CASE WHEN (SELECT string_agg(c.relname || '.' || a.privilege_type, ',' ORDER BY c.relname, a.privilege_type)
                    FROM pg_class c, aclexplode(c.relacl) a
                   WHERE c.oid IN ('public.seller_notifications'::regclass, 'public.seller_change_requests'::regclass)
                     AND a.grantee = 'service_role'::regrole)
                 = 'seller_change_requests.INSERT,seller_change_requests.SELECT,seller_notifications.INSERT,seller_notifications.SELECT'
             AND (SELECT string_agg(t.attname || '.' || a.privilege_type, ',' ORDER BY t.attname)
                    FROM pg_attribute t, aclexplode(t.attacl) a
                   WHERE t.attrelid = 'public.seller_notifications'::regclass AND a.grantee = 'service_role'::regrole)
                 = 'read_at.UPDATE,read_by.UPDATE'
             AND (SELECT string_agg(t.attname || '.' || a.privilege_type, ',' ORDER BY t.attname)
                    FROM pg_attribute t, aclexplode(t.attacl) a
                   WHERE t.attrelid = 'public.seller_change_requests'::regclass AND a.grantee = 'service_role'::regrole)
                 = 'reason.UPDATE,reviewed_at.UPDATE,reviewed_by.UPDATE,status.UPDATE'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R24DB-04 service_role is refused (42501): DELETE a message, change its subject, change a request''s payload',
       CASE WHEN pg_temp.raises('SET LOCAL ROLE service_role; DELETE FROM public.seller_notifications', '42501')
             AND pg_temp.raises('SET LOCAL ROLE service_role; UPDATE public.seller_notifications SET subject = ''x''', '42501')
             AND pg_temp.raises('SET LOCAL ROLE service_role; UPDATE public.seller_change_requests SET payload = ''{}''', '42501')
             AND pg_temp.raises('SET LOCAL ROLE anon; SELECT * FROM public.seller_notifications', '42501')
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== Functions (R24DB-05 .. 06)
INSERT INTO r
SELECT 'R24DB-05 the five trigger functions: owner postgres, search_path="", EXECUTE for nobody; the four that notify are SECURITY DEFINER',
       CASE WHEN (SELECT string_agg(f.proname || '=' || f.prosecdef::text, ',' ORDER BY f.proname) FROM pg_proc f
                   WHERE f.pronamespace = 'public'::regnamespace
                     AND (f.proname IN ('notify_seller_listing', 'notify_seller_enquiry', 'notify_seller_status', 'notify_seller_change_request')
                          OR f.proname = 'seller_change_requests_decided_immutable')
                     AND f.proconfig = ARRAY['search_path=""']
                     AND pg_get_userbyid(f.proowner) = 'postgres'
                     AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) a WHERE a.grantee <> f.proowner))
                 = 'notify_seller_change_request=true,notify_seller_enquiry=true,notify_seller_listing=true,notify_seller_status=true,seller_change_requests_decided_immutable=false'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R24DB-06 apply_seller_change_request: SECURITY INVOKER, owner postgres, search_path="", EXECUTE for service_role only',
       CASE WHEN (SELECT count(*) FROM pg_proc f
                   WHERE f.oid = to_regprocedure('public.apply_seller_change_request(uuid, uuid, timestamptz, jsonb)')
                     AND NOT f.prosecdef
                     AND f.proconfig = ARRAY['search_path=""']
                     AND pg_get_userbyid(f.proowner) = 'postgres'
                     AND has_function_privilege('service_role', f.oid, 'EXECUTE')
                     AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) a
                                      WHERE a.grantee NOT IN (f.proowner, 'service_role'::regrole))) = 1
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== Triggers (R24DB-07 .. 10)
INSERT INTO r
SELECT 'R24DB-07 the real approve and reject write one message each: name cut to 200, reason on the rejection only',
       CASE WHEN pg_temp.api(format('SELECT public.approve_ess_product_revision(%L, %L, (SELECT updated_at FROM public.ess_product_revisions WHERE id = %L))', pg_temp.rv(1), pg_temp.p(0), pg_temp.rv(1)))
             AND pg_temp.api(format('SELECT public.reject_ess_product_revision(%L, %L, %L, (SELECT updated_at FROM public.ess_product_revisions WHERE id = %L))', pg_temp.rv(2), pg_temp.p(0), 'Photo not clear', pg_temp.rv(2)))
             AND pg_temp.msgs('listing:') = '1|LISTING_APPROVED|' || repeat('n', 200) || '|-,1|LISTING_REJECTED|R24 AC|Photo not clear'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R24DB-08 handing over three lines of two sellers writes one message per seller, with the enquiry number only',
       CASE WHEN pg_temp.api(format('UPDATE public.web_intake_items SET seller_notified_at = now() WHERE intake_id = %L', pg_temp.intake()))
             AND pg_temp.msgs('enquiry:') = (SELECT '1|ENQUIRY_ASSIGNED|' || intake_number || '|-,2|ENQUIRY_ASSIGNED|' || intake_number || '|-'
                                               FROM public.web_intakes WHERE id = pg_temp.intake()::uuid)
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R24DB-09 suspending and reactivating a seller write one message each, without the internal reason',
       CASE WHEN pg_temp.api(format('UPDATE public.sellers SET status = ''SUSPENDED'', status_reason = ''internal'' WHERE id = %L', pg_temp.sl(2)))
             AND pg_temp.msgs('status:') = '2|SELLER_SUSPENDED|-|-'
             AND pg_temp.api(format('UPDATE public.sellers SET status = ''ACTIVE'', status_reason = NULL WHERE id = %L', pg_temp.sl(2)))
             AND pg_temp.val(format('SELECT string_agg(kind, '','' ORDER BY kind) FROM public.seller_notifications WHERE seller_id = %L AND source_key LIKE ''status:%%''', pg_temp.sl(2)))
                 = 'SELLER_REACTIVATED,SELLER_SUSPENDED'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R24DB-10 applying a request changes the seller and the request together and writes one message; so does rejecting one',
       CASE WHEN pg_temp.api(pg_temp.apply(1, '{"phone": "9000000002", "verification": null}', pg_temp.seller_at()))
             AND pg_temp.val(format('SELECT concat_ws(''|'', s.phone, (s.verification IS NULL)::text, c.status, c.reviewed_by) FROM public.sellers s JOIN public.seller_change_requests c ON c.seller_id = s.id WHERE c.id = %L', pg_temp.cr(1)))
                 = '9000000002|true|APPLIED|' || pg_temp.p(0)
             AND pg_temp.api(format('UPDATE public.seller_change_requests SET status = ''REJECTED'', reviewed_by = %L, reviewed_at = now(), reason = ''Send proof'' WHERE id = %L AND status = ''PENDING''', pg_temp.p(0), pg_temp.cr(2)))
             AND pg_temp.msgs('change:') = '1|CHANGE_REQUEST_DECIDED|APPLIED|-,2|CHANGE_REQUEST_DECIDED|REJECTED|Send proof'
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== Refusals (R24DB-11 .. 12)
INSERT INTO public.seller_change_requests (id, seller_id, requested_by, payload, base)
VALUES (pg_temp.cr(3)::uuid, pg_temp.sl(1)::uuid, pg_temp.p(1)::uuid, '{"phone": "9000000004"}', '{"phone": "9000000002"}');

INSERT INTO r
SELECT 'R24DB-11 apply refuses: SELLER_CHANGED, INVALID_PAYLOAD (status), NOT_PENDING, REQUEST_NOT_FOUND',
       CASE WHEN pg_temp.raises('SET LOCAL ROLE service_role; ' || pg_temp.apply(3, '{"phone": "9000000004"}', '''2026-01-01 00:00:00+00'''), 'P0001', 'SELLER_CHANGED:%')
             AND pg_temp.raises('SET LOCAL ROLE service_role; ' || pg_temp.apply(3, '{"status": "SUSPENDED"}', pg_temp.seller_at()), 'P0001', 'INVALID_PAYLOAD:%')
             AND pg_temp.raises('SET LOCAL ROLE service_role; ' || pg_temp.apply(1, '{}', pg_temp.seller_at()), 'P0001', 'NOT_PENDING:%')
             AND pg_temp.raises('SET LOCAL ROLE service_role; ' || pg_temp.apply(9, '{}', pg_temp.seller_at()), 'P0001', 'REQUEST_NOT_FOUND:%')
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R24DB-12 one PENDING request per seller (23505); a decided request cannot change; a rejection needs a reason (23514)',
       CASE WHEN pg_temp.raises(format('INSERT INTO public.seller_change_requests (seller_id, requested_by, payload, base) VALUES (%L, %L, ''{}'', ''{}'')', pg_temp.sl(1), pg_temp.p(1)), '23505')
             AND pg_temp.raises(format('UPDATE public.seller_change_requests SET reason = ''x'' WHERE id = %L', pg_temp.cr(1)), '23514', '%decided request%')
             AND pg_temp.raises(format('UPDATE public.seller_change_requests SET status = ''REJECTED'', reviewed_by = %L, reviewed_at = now() WHERE id = %L', pg_temp.p(0), pg_temp.cr(3)), '23514')
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== Columns and index (R24DB-13)
INSERT INTO r
SELECT 'R24DB-13 customer_removed_at and _by are set together or not at all; the seller index on activity_logs exists',
       CASE WHEN pg_temp.raises(format('UPDATE public.web_intake_items SET customer_removed_at = now() WHERE intake_id = %L', pg_temp.intake()), '23514')
             AND pg_temp.api(format('UPDATE public.web_intake_items SET customer_removed_at = now(), customer_removed_by = %L WHERE intake_id = %L', pg_temp.p(0), pg_temp.intake()))
             AND (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'activity_logs'
                     AND indexdef LIKE '%(seller_id, created_at DESC, id DESC) WHERE (seller_id IS NOT NULL)') = 1
       THEN 'PASS' ELSE 'FAIL' END;

SELECT test, result FROM r ORDER BY test;
ROLLBACK;
