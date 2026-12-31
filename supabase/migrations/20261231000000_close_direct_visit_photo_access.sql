-- Visit photos: signed-in tokens no longer reach the store directly.
-- Undo: supabase/rollback/20261231_close_direct_visit_photo_access_rollback.sql
--
-- Why: photos are read and saved by the PYS server (service_role) only. These two rules also let anyone with a staff
-- password list the photos straight from Supabase, past the second sign-in step that the server asks for.
-- get_user_role(uuid) keeps its grant: the rollback needs it.
-- Run inside ONE transaction, like every migration here. Run as postgres.

DROP POLICY IF EXISTS service_report_media_staff_tech_read ON storage.objects;
DROP POLICY IF EXISTS service_report_media_staff_tech_insert ON storage.objects;

-- End state: no rule of any store is left for the public key or for signed-in tokens.
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(policyname, ', ') INTO bad FROM pg_policies
  WHERE schemaname = 'storage' AND tablename = 'objects'
    AND roles && ARRAY['anon', 'authenticated', 'public']::name[];
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Other rules on storage.objects: %; review first; nothing changed', bad;
  END IF;
END $$;
