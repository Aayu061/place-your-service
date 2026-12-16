-- Undo 20261218000000_seller_users.sql (S14 R2.1): drops the guards on staff and app_role_grants, the five seller functions
-- (and the insert guard), the table seller_users, the two audit columns on activity_logs, the scope seller:access on ESS_WEB,
-- and the history row. Run it only after the API server is back on code that does not call these functions, and after
-- SELLER_PORTAL_ENABLED is off.
-- Idempotent: a second run finds nothing to drop and changes nothing.
-- Tests: server/tests/sellerUsersMigration.test.ts checks that this file drops exactly what the migration creates; the
-- staging run (--prelude-body of this file after the migration) belongs to the release task.
--
-- LOCKS. Right after BEGIN, public.seller_users and then public.activity_logs are locked ACCESS EXCLUSIVE (always in this
-- order) and held until COMMIT or ROLLBACK, so nothing can add a row between the guard and the DROPs. lock_timeout (10s, this
-- transaction only) bounds every wait: if a lock cannot be had in time the whole transaction is rolled back and nothing
-- changes. Run it again when the database is quieter.
--
-- REFUSALS. The guard stops with an error (and changes nothing) if this rollback would lose data:
--   (a) any row in public.seller_users (active or revoked: it is the record of who had access);
--   (b) any activity_logs row with a value in actor_kind or seller_id (dropping the column deletes it).
-- There is no force switch: after a checked backup and the owner's approval, deal with the rows in a separate transaction,
-- then run this again.

BEGIN;

SET LOCAL lock_timeout = '10s';
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.seller_users', 'public.activity_logs']
  LOOP
    IF to_regclass(t) IS NOT NULL THEN
      EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', t);
    END IF;
  END LOOP;
END $$;

-- Guard (checked before anything changes, with the locks above held). A table or column that is already gone is skipped.
DO $$
DECLARE
  n    bigint;
  c    text;
  lost text := '';
BEGIN
  IF to_regclass('public.seller_users') IS NOT NULL THEN
    SELECT count(*) INTO n FROM public.seller_users;
    IF n > 0 THEN
      lost := lost || format(' %s row(s) in public.seller_users;', n);
    END IF;
  END IF;
  -- Keep this list equal to the DROP COLUMN statements below.
  FOREACH c IN ARRAY ARRAY['actor_kind', 'seller_id']
  LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'activity_logs' AND column_name = c) THEN
      EXECUTE format('SELECT count(*) FROM public.activity_logs WHERE %I IS NOT NULL', c) INTO n;
      IF n > 0 THEN
        lost := lost || format(' %s activity_logs row(s) hold %s;', n, c);
      END IF;
    END IF;
  END LOOP;
  IF lost <> '' THEN
    RAISE EXCEPTION 'rollback refused: it would lose data:% Nothing changed. See REFUSALS in this file''s header.', lost;
  END IF;
END $$;

-- 1. Triggers first (the functions cannot be dropped while a trigger uses them).
DROP TRIGGER IF EXISTS trg_app_role_grants_not_seller_user ON public.app_role_grants;
DROP TRIGGER IF EXISTS trg_staff_not_seller_user ON public.staff;
DROP TRIGGER IF EXISTS trg_seller_users_insert_guard ON public.seller_users;

-- 2. Functions.
DROP FUNCTION IF EXISTS public.add_seller_user(uuid, uuid, text, uuid);
DROP FUNCTION IF EXISTS public.revoke_seller_user(uuid, uuid);
DROP FUNCTION IF EXISTS public.reissue_seller_access(uuid, uuid, timestamptz);
DROP FUNCTION IF EXISTS public.seller_session_check(uuid, uuid);
DROP FUNCTION IF EXISTS public.mark_seller_password_changed(uuid);
DROP FUNCTION IF EXISTS public.app_role_grants_not_seller_user_guard();
DROP FUNCTION IF EXISTS public.staff_not_seller_user_guard();
DROP FUNCTION IF EXISTS public.seller_users_insert_guard();

-- 3. The table (empty: guarded above). Its indexes and RLS go with it.
DROP TABLE IF EXISTS public.seller_users;

-- 4. Audit columns (every value is guarded above). Dropping a column drops its check and foreign key.
ALTER TABLE public.activity_logs DROP COLUMN IF EXISTS seller_id;
ALTER TABLE public.activity_logs DROP COLUMN IF EXISTS actor_kind;

-- 5. The scope.
UPDATE public.integration_clients
   SET scopes = array_remove(scopes, 'seller:access')
 WHERE client_code = 'ESS_WEB';

-- 6. Forget the migration in the history, so it counts as not applied.
DO $$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    EXECUTE $q$DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261218000000'$q$;
  END IF;
  IF to_regclass('public._staging_applied_migrations') IS NOT NULL THEN
    EXECUTE $q$DELETE FROM public._staging_applied_migrations WHERE name = '20261218000000_seller_users.sql'$q$;
  END IF;
END $$;

COMMIT;
