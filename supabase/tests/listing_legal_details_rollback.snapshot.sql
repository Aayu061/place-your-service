-- STAGING ONLY. A --prelude for listing_legal_details_rollback.staging.sql (no transaction control; runs inside the test's
-- transaction and is undone by its ROLLBACK). Records the database as it is BEFORE the migration prelude, so the test can
-- prove that migration + rollback leave it exactly as it was.
CREATE TEMP TABLE lld_before AS
SELECT (SELECT md5(replace(p.prosrc, E'\r', '')) FROM pg_proc p
         WHERE p.oid = to_regprocedure('public.approve_ess_product_revision(uuid, uuid, timestamptz)')) AS fn_src,
       (SELECT concat_ws('|', p.prosecdef, p.proconfig::text, p.proacl::text, p.prorettype::regtype::text, pg_get_function_identity_arguments(p.oid))
          FROM pg_proc p WHERE p.oid = to_regprocedure('public.approve_ess_product_revision(uuid, uuid, timestamptz)')) AS fn_meta,
       (SELECT string_agg(column_name || ':' || data_type || ':' || is_nullable, ',' ORDER BY ordinal_position)
          FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ess_products') AS cols,
       (SELECT string_agg(conname || ':' || pg_get_constraintdef(oid), ',' ORDER BY conname)
          FROM pg_constraint WHERE conrelid = 'public.ess_products'::regclass) AS cons;
