-- Undo 20261203000000_signed_in_read_rules.sql. Safe to run again.
-- 1. Table access: gives anon and authenticated back ALL privileges on the four tables, granted by postgres. On
--    PostgreSQL 17 that is arwdDxtm, exactly what live had on 3 Dec 2026 (read-only inspection). The order of entries
--    in the access list changes on re-grant; the privileges are identical.
-- 2. Row rules: the six earlier rules exactly as they were (20261115180000_ess_tables_and_speed_indexes.sql,
--    20261115190000_system_error_logs.sql). The service-role rules are not touched by either file.

BEGIN;
GRANT ALL ON TABLE public.contact_enquiries, public.database_backups_log, public.system_error_logs, public.ess_products
  TO anon, authenticated;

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
COMMIT;
