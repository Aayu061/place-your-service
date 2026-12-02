-- Close direct database access to four tables for the public key (anon) and signed-in users (authenticated).
-- Safe to run again. Undo: supabase/rollback/20261203_signed_in_read_rules_rollback.sql
--
-- 1. Table access: anon and authenticated lose every privilege on these four tables only. Nothing in the website,
--    dashboard or API reads them with those roles: the API server uses service_role, which keeps full access.
--    Schema access and every other table are unchanged.
-- 2. Row rules (second line, if access were ever granted again): only active PYS ADMIN/STAFF read the three staff
--    tables, only ADMIN marks error logs, nobody inserts enquiries or reads products directly.

REVOKE ALL ON TABLE public.contact_enquiries, public.database_backups_log, public.system_error_logs, public.ess_products
  FROM anon, authenticated;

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
