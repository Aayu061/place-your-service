-- Undo 20261203000000_signed_in_read_rules.sql. Run as postgres (the Supabase SQL editor does). All or nothing.
--
-- 1. Table access: restores, for anon and authenticated, exactly the privileges THIS database had before the
--    migration, read from the copy the migration saved in public._rollback_acl_20261203. Live gets MAINTAIN back
--    because live had it; staging does not, because staging never had it. Then it compares every access entry on the
--    four tables (all roles, grantor, grant option) with the saved copy and aborts the whole rollback on any difference.
--    The order of entries in the access list may change; the entries themselves are identical.
-- 2. Row rules: the six earlier rules exactly as they were (20261115180000, 20261115190000). Service-role rules untouched.
-- 3. Drops the saved copy. If the copy is missing or incomplete, nothing is changed.
-- 4. Removes the migration's history row (live and staging), so a later re-apply is recorded again.

BEGIN;

DO $$
DECLARE
  saved record;
  e record;
  diff bigint;
  saved_count bigint;
BEGIN
  IF to_regclass('public._rollback_acl_20261203') IS NULL THEN
    RAISE EXCEPTION 'No complete saved access list (public._rollback_acl_20261203 is missing); nothing restored';
  END IF;
  -- Dynamic SQL: a static reference to a missing table would fail before the check above could report it.
  EXECUTE $q$SELECT count(*) FROM public._rollback_acl_20261203
             WHERE table_name IN ('contact_enquiries', 'database_backups_log', 'system_error_logs', 'ess_products')$q$
    INTO saved_count;
  IF saved_count <> 4 THEN
    RAISE EXCEPTION 'No complete saved access list (% of 4 tables saved); nothing restored', saved_count;
  END IF;

  FOR saved IN EXECUTE 'SELECT table_name, acl FROM public._rollback_acl_20261203 ORDER BY table_name' LOOP
    -- Start from nothing for the two roles, then grant back exactly the saved entries.
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', saved.table_name);
    FOR e IN
      SELECT pg_get_userbyid(a.grantee) AS grantee, pg_get_userbyid(a.grantor) AS grantor, a.privilege_type, a.is_grantable
      FROM aclexplode(coalesce(saved.acl, '{}')::aclitem[]) a
      WHERE a.grantee <> 0 AND pg_get_userbyid(a.grantee) IN ('anon', 'authenticated')
    LOOP
      IF e.grantor <> current_user THEN
        RAISE EXCEPTION 'Saved % % on % was granted by %, not %: cannot restore it exactly',
          e.privilege_type, e.grantee, saved.table_name, e.grantor, current_user;
      END IF;
      EXECUTE format('GRANT %s ON TABLE public.%I TO %I%s', e.privilege_type, saved.table_name, e.grantee,
                     CASE WHEN e.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;

    -- Every entry (all roles) must now equal the saved copy, in both directions.
    WITH now_set AS (
      SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
      WHERE n.nspname = 'public' AND c.relname = saved.table_name
    ), saved_set AS (
      SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable FROM aclexplode(coalesce(saved.acl, '{}')::aclitem[]) a
    )
    SELECT (SELECT count(*) FROM (SELECT * FROM now_set EXCEPT SELECT * FROM saved_set) x)
         + (SELECT count(*) FROM (SELECT * FROM saved_set EXCEPT SELECT * FROM now_set) y)
      INTO diff;
    IF diff <> 0 THEN
      RAISE EXCEPTION 'Access on % differs from the saved copy in % entries after restore; nothing changed',
        saved.table_name, diff;
    END IF;
  END LOOP;
END $$;

DROP POLICY IF EXISTS "Staff read contact_enquiries" ON public.contact_enquiries;
DROP POLICY IF EXISTS "Staff read database_backups_log" ON public.database_backups_log;
DROP POLICY IF EXISTS "Staff read system_error_logs" ON public.system_error_logs;
DROP POLICY IF EXISTS "Admin update system_error_logs" ON public.system_error_logs;

DROP POLICY IF EXISTS "Public insert contact_enquiries" ON public.contact_enquiries;
CREATE POLICY "Public insert contact_enquiries" ON public.contact_enquiries FOR INSERT
  TO anon, authenticated, service_role WITH CHECK (true);

DROP POLICY IF EXISTS "Authenticated select contact_enquiries" ON public.contact_enquiries;
CREATE POLICY "Authenticated select contact_enquiries" ON public.contact_enquiries FOR SELECT
  TO authenticated, service_role USING (true);

DROP POLICY IF EXISTS "Authenticated select database_backups_log" ON public.database_backups_log;
CREATE POLICY "Authenticated select database_backups_log" ON public.database_backups_log FOR SELECT
  TO authenticated USING (true);

DROP POLICY IF EXISTS "Authenticated users can read system_error_logs" ON public.system_error_logs;
CREATE POLICY "Authenticated users can read system_error_logs" ON public.system_error_logs FOR SELECT
  TO authenticated USING (true);

DROP POLICY IF EXISTS "Authenticated users can update system_error_logs" ON public.system_error_logs;
CREATE POLICY "Authenticated users can update system_error_logs" ON public.system_error_logs FOR UPDATE
  TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Public read ess_products" ON public.ess_products;
CREATE POLICY "Public read ess_products" ON public.ess_products FOR SELECT
  TO anon, authenticated, service_role USING (true);

DROP TABLE public._rollback_acl_20261203;

-- 4. Forget the migration in the history, so it counts as not applied (live: schema_migrations; staging: the staging
--    runner's table). Only tables that exist on this database are touched.
DO $$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    EXECUTE $q$DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261203000000'$q$;
  END IF;
  IF to_regclass('public._staging_applied_migrations') IS NOT NULL THEN
    EXECUTE $q$DELETE FROM public._staging_applied_migrations WHERE name = '20261203000000_signed_in_read_rules.sql'$q$;
  END IF;
END $$;
COMMIT;
