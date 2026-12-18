-- STAGING ONLY (eqhnaarawjbnjikajfpz). Never run on live. Everything is rolled back, the rollback included.
-- Checks supabase/rollback/20261218_seller_users_rollback.sql against the real staging catalog (Supabase roles, default
-- privileges, auth schema), once migration 20261218000000_seller_users.sql is applied on staging (RELEASE-NOTES Step 2).
-- The same 6 checks as rollback-check.sql in the live release package, plus "the earlier state is back": everything the
-- rollback must not touch is exactly as it was just before the rollback ran.
--   SUR-00 the snapshot was taken on the migrated state (so no check below can pass because the migration was never there)
--   SUR-01 public.seller_users is gone; every other column in public is as before (only the 2 activity_logs columns left)
--   SUR-02 the five seller functions and the three guard functions are gone; every other public function is as before
--   SUR-03 no seller guard trigger is left (staff, app_role_grants, seller_users); every other trigger is as before
--   SUR-04 activity_logs.actor_kind and activity_logs.seller_id are gone; activity_logs keeps every row
--   SUR-05 ESS_WEB no longer holds seller:access; its other scopes (in order) and every other client's scopes are as before
--   SUR-06 the history row of 20261218000000 is gone (schema_migrations and _staging_applied_migrations, whichever
--          exist); every other history row is as before
-- The runner runs the preludes INSIDE this test's transaction (after BEGIN), in this order: the snapshot, then the rollback
-- body (--prelude-body drops the rollback's own BEGIN; and COMMIT;). The final ROLLBACK undoes all of it:
--   node server/scripts/run-staging-sql-test.cjs --prelude supabase/tests/seller_users_rollback.snapshot.sql
--     --prelude-body supabase/rollback/20261218_seller_users_rollback.sql
--     supabase/tests/seller_users_rollback.staging.sql
-- Without the rollback prelude, SUR-01 to SUR-06 FAIL; without the snapshot prelude the run stops with an error (both
-- proven on PGlite, Task 6 fix wave). If the rollback refuses ("rollback refused: it would lose data"), the run stops with
-- that error: staging holds seller_users rows or activity_logs rows with actor_kind / seller_id (the real-session script,
-- Step 2b, writes such rows, so run this check BEFORE Step 2b).
-- Output: rows (test, result PASS / FAIL). The runner fails on any FAIL or SKIP, or if the row count differs from the line below.
-- expect-rows: 7

BEGIN;
CREATE TEMP TABLE rb_now AS SELECT * FROM pg_temp.rb_state();  -- fails (no such function) if the snapshot prelude did not run
CREATE TEMP TABLE r (test text, result text);

-- True if the two sets of (item, extra) rows are equal.
CREATE FUNCTION pg_temp.same_set(p_expected text, p_current text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v_diff bigint;
BEGIN
  EXECUTE format('SELECT count(*) FROM ((%s EXCEPT %s) UNION ALL (%s EXCEPT %s)) d', p_expected, p_current, p_current, p_expected)
    INTO v_diff;
  RETURN v_diff = 0;
END;
$$;

INSERT INTO r SELECT 'SUR-00 the snapshot was taken on the migrated state (table, function, column, scope, history row)',
  CASE WHEN EXISTS (SELECT 1 FROM rb_snap WHERE kind = 'col' AND extra = 'seller_users.id')
        AND EXISTS (SELECT 1 FROM rb_snap WHERE kind = 'fn' AND extra = 'add_seller_user')
        AND EXISTS (SELECT 1 FROM rb_snap WHERE kind = 'col' AND extra = 'activity_logs.seller_id')
        AND EXISTS (SELECT 1 FROM rb_snap WHERE kind = 'scope' AND item = 'ESS_WEB' AND 'seller:access' = ANY (string_to_array(extra, ',')))
        AND EXISTS (SELECT 1 FROM rb_snap WHERE kind = 'hist'
                     AND item IN ('schema_migrations 20261218000000', '_staging_applied_migrations 20261218000000_seller_users.sql'))
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r SELECT 'SUR-01 seller_users dropped; every other column in public as before',
  CASE WHEN to_regclass('public.seller_users') IS NULL
        AND NOT EXISTS (SELECT 1 FROM rb_now WHERE kind = 'col' AND extra LIKE 'seller\_users.%')
        AND pg_temp.same_set(
          $e$SELECT item, extra FROM rb_snap WHERE kind = 'col' AND extra NOT LIKE 'seller\_users.%'
               AND extra NOT IN ('activity_logs.actor_kind', 'activity_logs.seller_id')$e$,
          $c$SELECT item, extra FROM rb_now WHERE kind = 'col'$c$)
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r SELECT 'SUR-02 the five seller functions and the three guard functions dropped; every other public function as before',
  CASE WHEN NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                         WHERE n.nspname = 'public' AND p.proname IN ('add_seller_user', 'revoke_seller_user', 'reissue_seller_access',
                           'seller_session_check', 'mark_seller_password_changed', 'seller_users_insert_guard',
                           'staff_not_seller_user_guard', 'app_role_grants_not_seller_user_guard'))
        AND pg_temp.same_set(
          $e$SELECT item, extra FROM rb_snap WHERE kind = 'fn' AND extra NOT IN ('add_seller_user', 'revoke_seller_user',
               'reissue_seller_access', 'seller_session_check', 'mark_seller_password_changed', 'seller_users_insert_guard',
               'staff_not_seller_user_guard', 'app_role_grants_not_seller_user_guard')$e$,
          $c$SELECT item, extra FROM rb_now WHERE kind = 'fn'$c$)
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r SELECT 'SUR-03 no seller guard trigger left on staff, app_role_grants or seller_users; every other trigger as before',
  CASE WHEN NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE NOT t.tgisinternal
                         AND t.tgname IN ('trg_staff_not_seller_user', 'trg_app_role_grants_not_seller_user', 'trg_seller_users_insert_guard'))
        AND pg_temp.same_set(
          $e$SELECT item, extra FROM rb_snap WHERE kind = 'trg'
               AND extra NOT IN ('trg_staff_not_seller_user', 'trg_app_role_grants_not_seller_user', 'trg_seller_users_insert_guard')$e$,
          $c$SELECT item, extra FROM rb_now WHERE kind = 'trg'$c$)
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r SELECT 'SUR-04 activity_logs.actor_kind and activity_logs.seller_id dropped; activity_logs keeps every row',
  CASE WHEN NOT EXISTS (SELECT 1 FROM information_schema.columns
                         WHERE table_schema = 'public' AND table_name = 'activity_logs' AND column_name IN ('actor_kind', 'seller_id'))
        AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'activity_logs')
        AND (SELECT extra FROM rb_now WHERE kind = 'meta' AND item = 'activity_logs rows')
            IS NOT DISTINCT FROM (SELECT extra FROM rb_snap WHERE kind = 'meta' AND item = 'activity_logs rows')
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r SELECT 'SUR-05 ESS_WEB no longer holds seller:access; its other scopes and every other client as before',
  CASE WHEN NOT EXISTS (SELECT 1 FROM public.integration_clients WHERE client_code = 'ESS_WEB' AND 'seller:access' = ANY (scopes))
        AND EXISTS (SELECT 1 FROM public.integration_clients WHERE client_code = 'ESS_WEB')
        AND pg_temp.same_set(
          $e$SELECT item, CASE WHEN item = 'ESS_WEB' THEN array_to_string(array_remove(string_to_array(extra, ','), 'seller:access'), ',')
                               ELSE extra END
               FROM rb_snap WHERE kind = 'scope'$e$,
          $c$SELECT item, extra FROM rb_now WHERE kind = 'scope'$c$)
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r SELECT 'SUR-06 migration history row 20261218000000 removed; every other history row as before',
  CASE WHEN NOT EXISTS (SELECT 1 FROM rb_now WHERE kind = 'hist'
                         AND item IN ('schema_migrations 20261218000000', '_staging_applied_migrations 20261218000000_seller_users.sql'))
        AND pg_temp.same_set(
          $e$SELECT item, extra FROM rb_snap WHERE kind = 'hist'
               AND item NOT IN ('schema_migrations 20261218000000', '_staging_applied_migrations 20261218000000_seller_users.sql')$e$,
          $c$SELECT item, extra FROM rb_now WHERE kind = 'hist'$c$)
       THEN 'PASS' ELSE 'FAIL' END;

SELECT test, result FROM r ORDER BY test;
ROLLBACK;
