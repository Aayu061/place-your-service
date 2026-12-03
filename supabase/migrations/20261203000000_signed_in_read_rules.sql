-- Close direct database access to four tables for the public key (anon) and signed-in users (authenticated).
-- Safe to run again. Undo: supabase/rollback/20261203_signed_in_read_rules_rollback.sql
--
-- 1. Table access: anon and authenticated lose every privilege on these four tables only. Nothing in the website,
--    dashboard or API reads them with those roles: the API server uses service_role, which keeps full access.
--    Schema access and every other table are unchanged.
-- 2. Row rules (second line, if access were ever granted again): only active PYS ADMIN/STAFF read the three staff
--    tables, only ADMIN marks error logs, nobody inserts enquiries or reads products directly.

-- 0. Save each table's exact access list first, so the rollback can restore what THIS database had (live and staging
--    differ). Stored as text (aclitem columns would block a future PostgreSQL upgrade). The first save is kept: running
--    this file again never overwrites it. The rollback restores from it and then drops the table.
--    Only the table owner (the role running this, postgres) can use it: every grant, including service_role and any
--    default grant, is removed, and the migration stops if that is not true afterwards.
-- Run it inside ONE transaction, so that if any statement fails nothing (copy, access or rules) is changed. The file has
-- no BEGIN/COMMIT of its own, like every other migration here: the staging runner wraps it together with its history
-- row, and the live paste file (PYS-ESS-docs) wraps it with BEGIN/COMMIT and the schema_migrations row.

-- Column-level grants are not in the table access list, so the saved copy cannot hold them and the rollback could not
-- restore them. Neither database has any today; stop rather than lose one.
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace s ON s.oid = c.relnamespace
  WHERE s.nspname = 'public' AND a.attacl IS NOT NULL AND NOT a.attisdropped
    AND c.relname IN ('contact_enquiries', 'database_backups_log', 'system_error_logs', 'ess_products');
  IF n > 0 THEN
    RAISE EXCEPTION '% column-level grant(s) exist on the four tables; the rollback could not restore them; nothing changed', n;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public._rollback_acl_20261203 (
  table_name text PRIMARY KEY,
  acl        text,
  saved_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public._rollback_acl_20261203 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public._rollback_acl_20261203 FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO public._rollback_acl_20261203 (table_name, acl)
SELECT c.relname, c.relacl::text
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname IN ('contact_enquiries', 'database_backups_log', 'system_error_logs', 'ess_products')
ON CONFLICT (table_name) DO NOTHING;

DO $$
DECLARE r text;
BEGIN
  IF (SELECT count(*) FROM public._rollback_acl_20261203
      WHERE table_name IN ('contact_enquiries', 'database_backups_log', 'system_error_logs', 'ess_products')) <> 4 THEN
    RAISE EXCEPTION 'Saved access copy is incomplete; nothing changed';
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_table_privilege(r, 'public._rollback_acl_20261203', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
       OR has_any_column_privilege(r, 'public._rollback_acl_20261203', 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'Saved access copy is open to %; nothing changed', r;
    END IF;
  END LOOP;
  IF (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public._rollback_acl_20261203'::regclass) <> current_user THEN
    RAISE EXCEPTION 'Saved access copy is not owned by %; nothing changed', current_user;
  END IF;
END $$;

-- The saved copy (just made, or kept from an earlier run) must be this database's access BEFORE the migration, or the
-- rollback could not restore it. It is checked, never overwritten. Stop unless, for each of the four tables:
--   a. the copy has exactly these four rows and an access list for each;
--   b. anon and authenticated each have at least one saved entry (a copy taken after the migration has none);
--   c. every saved anon/authenticated entry was granted by the role running this (the rollback can only re-grant those);
--   d. every other entry (owner, service_role, PUBLIC, any other role) is identical to the table's access now: the
--      migration never touches those, so any difference means the copy belongs to another state or database;
--   e. anon/authenticated hold nothing now that the copy does not have (after the migration they hold nothing; on the
--      first run, now == copy).
DO $$
DECLARE
  t text;
  saved_acl aclitem[];
  now_acl aclitem[];
  n bigint;
BEGIN
  IF (SELECT count(*) FROM public._rollback_acl_20261203) <> 4 THEN
    RAISE EXCEPTION 'Saved access copy must hold exactly the four tables; nothing changed';
  END IF;
  FOREACH t IN ARRAY ARRAY['contact_enquiries', 'database_backups_log', 'system_error_logs', 'ess_products'] LOOP
    SELECT s.acl::aclitem[] INTO saved_acl FROM public._rollback_acl_20261203 s WHERE s.table_name = t;
    IF saved_acl IS NULL THEN
      RAISE EXCEPTION 'Saved access copy for % is empty; cannot establish the pre-migration access; nothing changed', t;
    END IF;
    SELECT c.relacl INTO now_acl FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
      WHERE s.nspname = 'public' AND c.relname = t;

    IF NOT EXISTS (SELECT 1 FROM aclexplode(saved_acl) a WHERE a.grantee <> 0 AND pg_get_userbyid(a.grantee) = 'anon')
       OR NOT EXISTS (SELECT 1 FROM aclexplode(saved_acl) a WHERE a.grantee <> 0 AND pg_get_userbyid(a.grantee) = 'authenticated') THEN
      RAISE EXCEPTION 'Saved access copy for % has no anon or no authenticated entry: it is not the pre-migration access; nothing changed', t;
    END IF;

    SELECT count(*) INTO n FROM aclexplode(saved_acl) a
      WHERE a.grantee <> 0 AND pg_get_userbyid(a.grantee) IN ('anon', 'authenticated') AND pg_get_userbyid(a.grantor) <> current_user;
    IF n > 0 THEN
      RAISE EXCEPTION 'Saved access copy for % has % anon/authenticated entries granted by another role; the rollback could not restore them; nothing changed', t, n;
    END IF;

    WITH saved_other AS (
      SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable FROM aclexplode(saved_acl) a
      WHERE a.grantee = 0 OR pg_get_userbyid(a.grantee) NOT IN ('anon', 'authenticated')
    ), now_other AS (
      SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable FROM aclexplode(coalesce(now_acl, '{}')) a
      WHERE a.grantee = 0 OR pg_get_userbyid(a.grantee) NOT IN ('anon', 'authenticated')
    )
    SELECT (SELECT count(*) FROM (SELECT * FROM saved_other EXCEPT SELECT * FROM now_other) x)
         + (SELECT count(*) FROM (SELECT * FROM now_other EXCEPT SELECT * FROM saved_other) y) INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION 'Saved access copy for % differs from the current access of the other roles in % entries: it does not match this database; nothing changed', t, n;
    END IF;

    SELECT count(*) INTO n FROM (
      SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable FROM aclexplode(coalesce(now_acl, '{}')) a
      WHERE a.grantee <> 0 AND pg_get_userbyid(a.grantee) IN ('anon', 'authenticated')
      EXCEPT
      SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable FROM aclexplode(saved_acl) a
    ) z;
    IF n > 0 THEN
      RAISE EXCEPTION 'anon/authenticated hold % privilege(s) on % that the saved copy does not have: it is not the pre-migration access; nothing changed', n, t;
    END IF;
  END LOOP;
END $$;

REVOKE ALL ON TABLE public.contact_enquiries, public.database_backups_log, public.system_error_logs, public.ess_products
  FROM anon, authenticated;

-- REVOKE only removes what this role granted. Stop if anon or authenticated still hold any privilege (for example one
-- granted by another role, or through PUBLIC), on the table or on any single column, rather than report success with
-- access left open.
DO $$
DECLARE r text; t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['contact_enquiries', 'database_backups_log', 'system_error_logs', 'ess_products'] LOOP
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF has_table_privilege(r, 'public.' || t, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN') THEN
        RAISE EXCEPTION '% still has access to % after REVOKE (granted by another role or PUBLIC); nothing changed', r, t;
      END IF;
      IF has_any_column_privilege(r, 'public.' || t, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION '% still has column access to % after REVOKE (granted by another role or PUBLIC); nothing changed', r, t;
      END IF;
    END LOOP;
  END LOOP;
END $$;

DROP POLICY IF EXISTS "Public insert contact_enquiries" ON public.contact_enquiries;
DROP POLICY IF EXISTS "Authenticated select contact_enquiries" ON public.contact_enquiries;
DROP POLICY IF EXISTS "Staff read contact_enquiries" ON public.contact_enquiries;
CREATE POLICY "Staff read contact_enquiries" ON public.contact_enquiries FOR SELECT TO authenticated
  USING (public.get_user_role((SELECT auth.uid())) IN ('ADMIN', 'STAFF'));

DROP POLICY IF EXISTS "Authenticated select database_backups_log" ON public.database_backups_log;
DROP POLICY IF EXISTS "Staff read database_backups_log" ON public.database_backups_log;
CREATE POLICY "Staff read database_backups_log" ON public.database_backups_log FOR SELECT TO authenticated
  USING (public.get_user_role((SELECT auth.uid())) IN ('ADMIN', 'STAFF'));

DROP POLICY IF EXISTS "Authenticated users can read system_error_logs" ON public.system_error_logs;
DROP POLICY IF EXISTS "Authenticated users can update system_error_logs" ON public.system_error_logs;
DROP POLICY IF EXISTS "Staff read system_error_logs" ON public.system_error_logs;
DROP POLICY IF EXISTS "Admin update system_error_logs" ON public.system_error_logs;
CREATE POLICY "Staff read system_error_logs" ON public.system_error_logs FOR SELECT TO authenticated
  USING (public.get_user_role((SELECT auth.uid())) IN ('ADMIN', 'STAFF'));
CREATE POLICY "Admin update system_error_logs" ON public.system_error_logs FOR UPDATE TO authenticated
  USING (public.get_user_role((SELECT auth.uid())) = 'ADMIN')
  WITH CHECK (public.get_user_role((SELECT auth.uid())) = 'ADMIN');

DROP POLICY IF EXISTS "Public read ess_products" ON public.ess_products;
