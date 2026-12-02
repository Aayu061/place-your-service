-- Undo 20261203000000_signed_in_read_rules.sql: puts back the six earlier rules exactly as they were
-- (20261115180000_ess_tables_and_speed_indexes.sql, 20261115190000_system_error_logs.sql). Safe to run again.
-- The service-role rules on these tables are not touched by either file.

BEGIN;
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
