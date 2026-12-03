-- STAGING ONLY (eqhnaarawjbnjikajfpz). Never run on live. Everything is rolled back.
-- Checks migration 20261203000000_signed_in_read_rules.sql (spec tests F0-06 to F0-10, F0-14).
--
-- Two layers are checked:
--   1. Grants: anon and authenticated hold no privilege at all on the four tables; service_role keeps full access.
--   2. Row rules: to test the rules themselves, the run temporarily GRANTs schema usage and table access to anon and
--      authenticated (as they would be if a grant were ever restored), then signs in as each kind of user.
-- Expected (41 rows): before the migration 23 FAIL (8 grants + 15 rules), 17 PASS, 1 N/A (no saved copy yet);
-- after it 41 PASS.
-- Every change (test rows, temporary grants, the deactivated admin) is undone by the final ROLLBACK.
--
-- Run: node server/scripts/run-staging-sql-test.cjs supabase/tests/signed_in_read_rules.staging.sql
-- Output: 41 rows (test, result PASS / FAIL / SKIP / N/A). SKIP only if staging has no active staff member at all; with
-- no active admin, the staff member is promoted to ADMIN inside the transaction for the admin checks. The runner fails on
-- any FAIL or SKIP, or if the row count differs from the line below.
-- expect-rows: 41

BEGIN;
CREATE TEMP TABLE r (test text, result text);
GRANT ALL ON r TO anon, authenticated, service_role;

-- Layer 1: real grants (before anything is granted below)
INSERT INTO r
SELECT 'grants: ' || who || ' has no access to ' || t,
       CASE WHEN has_table_privilege(who, 'public.' || t,
              'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN') THEN 'FAIL' ELSE 'PASS' END
FROM unnest(ARRAY['anon', 'authenticated']) who,
     unnest(ARRAY['contact_enquiries', 'system_error_logs', 'database_backups_log', 'ess_products']) t;
INSERT INTO r
SELECT 'grants: service_role keeps full access to ' || t,
       CASE WHEN has_table_privilege('service_role', 'public.' || t, 'SELECT')
             AND has_table_privilege('service_role', 'public.' || t, 'INSERT')
             AND has_table_privilege('service_role', 'public.' || t, 'UPDATE')
             AND has_table_privilege('service_role', 'public.' || t, 'DELETE') THEN 'PASS' ELSE 'FAIL' END
FROM unnest(ARRAY['contact_enquiries', 'system_error_logs', 'database_backups_log', 'ess_products']) t;
INSERT INTO r
SELECT 'grants: saved rollback copy is closed to anon, authenticated and service_role',
       CASE WHEN to_regclass('public._rollback_acl_20261203') IS NULL THEN 'N/A'
            WHEN EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) who
                         WHERE has_table_privilege(who, 'public._rollback_acl_20261203',
                                 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
                            OR has_any_column_privilege(who, 'public._rollback_acl_20261203', 'SELECT, INSERT, UPDATE, REFERENCES'))
            THEN 'FAIL' ELSE 'PASS' END;

-- Layer 2 set-up: test rows, temporary access, one active admin and one active staff member
INSERT INTO public.contact_enquiries (name, phone) VALUES ('rls-test', '0000000000');
INSERT INTO public.system_error_logs (message) VALUES ('rls-test');
INSERT INTO public.database_backups_log (file_name, format) VALUES ('rls-test', 'sql');
INSERT INTO public.ess_products (id, name) VALUES ('rls-test', 'rls-test');
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.contact_enquiries, public.system_error_logs, public.database_backups_log,
  public.ess_products TO anon, authenticated;
SELECT set_config('test.admin', COALESCE((SELECT profile_id::text FROM public.staff WHERE is_active AND role = 'ADMIN' LIMIT 1), ''), true),
       set_config('test.staff', COALESCE((SELECT profile_id::text FROM public.staff WHERE is_active AND role = 'STAFF' LIMIT 1), ''), true);

-- Rows the current user can see in each table. Staff and admin should see the three staff tables; nobody may read
-- ess_products directly. "permission denied" counts as nothing visible.
CREATE FUNCTION pg_temp.visible(who text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text; n bigint;
BEGIN
  FOREACH t IN ARRAY ARRAY['contact_enquiries', 'system_error_logs', 'database_backups_log', 'ess_products'] LOOP
    BEGIN
      EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    EXCEPTION WHEN insufficient_privilege THEN n := 0;
    END;
    INSERT INTO r VALUES (who || ' reads ' || t, CASE
      WHEN who IN ('staff', 'admin') AND t <> 'ess_products' THEN CASE WHEN n > 0 THEN 'PASS' ELSE 'FAIL' END
      ELSE CASE WHEN n = 0 THEN 'PASS' ELSE 'FAIL' END END);
  END LOOP;
END $$;

CREATE FUNCTION pg_temp.updates_logs(who text, allowed boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE n bigint;
BEGIN
  BEGIN
    UPDATE public.system_error_logs SET message = 'rls-changed' WHERE message LIKE 'rls-%';
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege THEN n := 0;
  END;
  INSERT INTO r VALUES (who || ' update of error logs ' || CASE WHEN allowed THEN 'allowed' ELSE 'blocked' END,
                        CASE WHEN (n > 0) = allowed THEN 'PASS' ELSE 'FAIL' END);
END $$;

CREATE FUNCTION pg_temp.cannot_insert_enquiry(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.contact_enquiries (name, phone) VALUES ('rls-insert', '1');
  INSERT INTO r VALUES (who || ' cannot insert enquiry', 'FAIL');
EXCEPTION WHEN insufficient_privilege THEN
  INSERT INTO r VALUES (who || ' cannot insert enquiry', 'PASS');
END $$;

GRANT EXECUTE ON FUNCTION pg_temp.visible(text), pg_temp.updates_logs(text, boolean),
  pg_temp.cannot_insert_enquiry(text) TO anon, authenticated, service_role;

-- anon (F0-09, F0-14)
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;
SELECT pg_temp.visible('anon');
SELECT pg_temp.cannot_insert_enquiry('anon');
RESET ROLE;

-- signed in, no staff row (F0-06, F0-07)
SELECT set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
SET LOCAL ROLE authenticated;
SELECT pg_temp.visible('non-staff');
SELECT pg_temp.updates_logs('non-staff', false);
SELECT pg_temp.cannot_insert_enquiry('non-staff');
RESET ROLE;

-- staff and admin (F0-08)
SELECT set_config('request.jwt.claims', json_build_object('sub', current_setting('test.staff'), 'role', 'authenticated')::text, true)
 WHERE current_setting('test.staff') <> '';
SET LOCAL ROLE authenticated;
SELECT pg_temp.visible('staff') WHERE current_setting('test.staff') <> '';
SELECT pg_temp.updates_logs('staff', false) WHERE current_setting('test.staff') <> '';
RESET ROLE;
-- Staging may have no active admin: promote the staff member for the admin checks (undone by the final ROLLBACK).
UPDATE public.staff SET role = 'ADMIN'
 WHERE current_setting('test.admin') = '' AND current_setting('test.staff') <> '' AND profile_id::text = current_setting('test.staff');
SELECT set_config('test.admin', current_setting('test.staff'), true) WHERE current_setting('test.admin') = '';
SELECT set_config('request.jwt.claims', json_build_object('sub', current_setting('test.admin'), 'role', 'authenticated')::text, true)
 WHERE current_setting('test.admin') <> '';
SET LOCAL ROLE authenticated;
SELECT pg_temp.visible('admin') WHERE current_setting('test.admin') <> '';
SELECT pg_temp.updates_logs('admin', true) WHERE current_setting('test.admin') <> '';
RESET ROLE;

-- deactivated staff (admin's session kept) reads nothing
UPDATE public.staff SET is_active = false WHERE profile_id::text = current_setting('test.admin');
SET LOCAL ROLE authenticated;
SELECT pg_temp.visible('deactivated') WHERE current_setting('test.admin') <> '';
RESET ROLE;

-- the API server (service role) is unaffected
SET LOCAL ROLE service_role;
INSERT INTO r SELECT 'service role reads error logs', CASE WHEN count(*) > 0 THEN 'PASS' ELSE 'FAIL' END FROM public.system_error_logs;
SELECT pg_temp.updates_logs('service role', true);
RESET ROLE;

INSERT INTO r SELECT 'staging has an admin and a staff member',
  CASE WHEN current_setting('test.admin') <> '' AND current_setting('test.staff') <> '' THEN 'PASS' ELSE 'SKIP' END;
SELECT test, result FROM r ORDER BY result, test;
ROLLBACK;
