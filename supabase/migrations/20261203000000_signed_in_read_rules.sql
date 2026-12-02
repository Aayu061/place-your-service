-- Tighten row rules on four tables for signed-in and anonymous database users. Safe to run again.
--
-- anon and authenticated have no table grants in public (20261105144452), so these rules are the second line:
-- if a grant is ever restored, only active PYS ADMIN/STAFF can read, only ADMIN can mark error logs, and nobody
-- can insert enquiries or read products directly. The API server uses the service role and is not affected.
-- Undo: supabase/rollback/20261203_signed_in_read_rules_rollback.sql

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
