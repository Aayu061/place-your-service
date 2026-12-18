-- STAGING ONLY (eqhnaarawjbnjikajfpz). Prelude for supabase/tests/seller_users_rollback.staging.sql: never run on its own.
-- It runs INSIDE that test's transaction (run-staging-sql-test.cjs --prelude), BEFORE the rollback body, and only records
-- the state the rollback starts from (migration 20261218000000 applied) in a temp table. The test's final ROLLBACK
-- undoes it. No transaction control (the runner refuses a prelude that has any).
--
-- pg_temp.rb_state() lists, one row per item (kind, item, extra):
--   fn     every function in public (regprocedure; extra = its name)
--   trg    every user trigger (table and name; extra = the trigger name)
--   col    every column in public (table.column type; extra = table.column)
--   scope  every integration client's scopes (extra = the scopes, in order)
--   hist   every migration history row (supabase_migrations.schema_migrations and public._staging_applied_migrations,
--          whichever exist)
--   meta   activity_logs row count
CREATE FUNCTION pg_temp.rb_state() RETURNS TABLE (kind text, item text, extra text) LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
    SELECT 'fn', p.oid::regprocedure::text, p.proname::text
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public';
  RETURN QUERY
    SELECT 'trg', t.tgrelid::regclass::text || ' ' || t.tgname::text, t.tgname::text FROM pg_trigger t WHERE NOT t.tgisinternal;
  RETURN QUERY
    SELECT 'col', c.table_name::text || '.' || c.column_name::text || ' ' || c.data_type::text, c.table_name::text || '.' || c.column_name::text
      FROM information_schema.columns c WHERE c.table_schema = 'public';
  RETURN QUERY
    SELECT 'scope', ic.client_code::text, array_to_string(ic.scopes, ',') FROM public.integration_clients ic;
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    RETURN QUERY EXECUTE $q$SELECT 'hist'::text, 'schema_migrations ' || version::text, NULL::text FROM supabase_migrations.schema_migrations$q$;
  END IF;
  IF to_regclass('public._staging_applied_migrations') IS NOT NULL THEN
    RETURN QUERY EXECUTE $q$SELECT 'hist'::text, '_staging_applied_migrations ' || name::text, NULL::text FROM public._staging_applied_migrations$q$;
  END IF;
  RETURN QUERY SELECT 'meta', 'activity_logs rows', (SELECT count(*) FROM public.activity_logs)::text;
END;
$$;

CREATE TEMP TABLE rb_snap AS SELECT * FROM pg_temp.rb_state();
