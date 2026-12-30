-- Undo 20261231000000_close_direct_visit_photo_access.sql. Run as postgres. All or nothing.
-- Puts back the two rules exactly as 20261112131000_service_report_media_bucket.sql made them, and removes the
-- migration's history row.

BEGIN;

DROP POLICY IF EXISTS service_report_media_staff_tech_read ON storage.objects;
CREATE POLICY service_report_media_staff_tech_read
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'service-report-media'
    AND public.get_user_role((SELECT auth.uid())) IN ('ADMIN', 'STAFF', 'TECHNICIAN')
  );

DROP POLICY IF EXISTS service_report_media_staff_tech_insert ON storage.objects;
CREATE POLICY service_report_media_staff_tech_insert
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'service-report-media'
    AND public.get_user_role((SELECT auth.uid())) IN ('ADMIN', 'STAFF', 'TECHNICIAN')
  );

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231000000';

COMMIT;
