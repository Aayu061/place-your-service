-- Close the database to the public key (anon) and to signed-in users (authenticated) on the older objects that are
-- still open to them. Undo: supabase/rollback/20261217_close_legacy_api_access_rollback.sql
--
-- Why: the 7 Dec grants audit (PYS-ESS-docs/plans/r1-grants-audit-2026-12/RESULT.md) found 26 older tables with every
-- privilege (incl. TRUNCATE, TRIGGER, REFERENCES, MAINTAIN) for anon and authenticated, the sequence ac_asset_code_seq,
-- and up to 19 public functions executable by them (anon can call get_next_essc_code() and use up asset codes). Row rules
-- keep anon out of the rows, but not TRUNCATE/REFERENCES/TRIGGER, and nothing needs any of this access:
--   - the PYS API server uses service_role only (server/src/lib/supabase.ts), which keeps all of its access;
--   - the PYS dashboard and the ESS admin use Supabase only to sign in (auth), never to read tables or call functions;
--   - nothing reads these tables with the public key.
-- Kept on purpose: authenticated may still EXECUTE public.get_user_role(uuid), because the two storage rules on
-- service-report-media call it for signed-in users with their own id. It cannot be used to look up other users: since
-- 20261125010000_get_user_role_self_only it returns NULL for an anon/authenticated caller asking about any id but
-- auth.uid() (reviewed 17 Dec; deliberate, documented exception). Row rules (policies) are not changed: without table access they
-- are not used, and the rollback does not need to rebuild them.
--
-- 1. Saves the exact access list of every object it changes (public._rollback_acl_20261217), first run only.
-- 2. Tables: anon and authenticated lose every privilege on the public tables they can reach. These must be among the
--    26 tables of the audit; any other table stops the migration (review it first).
-- 3. Sequences: anon and authenticated lose every privilege (ac_asset_code_seq only; anything else stops it).
-- 4. Functions (not those of extensions): service_role gets EXECUTE explicitly, then PUBLIC, anon and authenticated
--    lose it; authenticated gets EXECUTE back on get_user_role(uuid) only.
-- 5. Defaults for objects postgres creates later: in public, no more automatic access for anon and authenticated on
--    new tables, sequences and functions; and, in every schema, new functions created by postgres are no longer
--    executable by PUBLIC (PostgreSQL's built-in default). Audit 17 Dec: postgres owns 72 own functions, all in public;
--    no global default entry existed; Supabase's extension event triggers run as supabase_admin, whose defaults
--    postgres cannot change and this does not touch. New functions in public still get service_role EXECUTE from the
--    public default; anything else must be granted explicitly by the migration that creates it.
-- 6. Checks the end state and stops (nothing changed) if anything is still open or service_role lost access.
--
-- Run inside ONE transaction, like every migration here: the staging runner and the live paste file wrap it with the
-- history row. Run as postgres (Supabase SQL editor / connector).

DO $$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Run this as postgres (now: %); nothing changed', current_user;
  END IF;
END $$;

-- 1. Saved copy. acl = the effective access list as text: a NULL list (built-in default) is stored as that default,
--    so the rollback can restore and compare it exactly. kind 'default' rows: name = object type (r, S, f), acl NULL
--    when postgres had no default-privilege entry for that type in public. kind 'default_global' row 'f': postgres's
--    global (all schemas) default for functions, NULL when there was none (= built-in: PUBLIC and owner EXECUTE).
CREATE TABLE IF NOT EXISTS public._rollback_acl_20261217 (
  kind     text NOT NULL CHECK (kind IN ('table', 'sequence', 'function', 'default', 'default_global')),
  name     text NOT NULL,
  acl      text,
  saved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, name)
);
ALTER TABLE public._rollback_acl_20261217 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public._rollback_acl_20261217 FROM PUBLIC, anon, authenticated, service_role;

-- Column-level grants are not in a table's access list, so the copy could not hold them. Stop rather than lose one.
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace s ON s.oid = c.relnamespace
  WHERE s.nspname = 'public' AND a.attacl IS NOT NULL AND NOT a.attisdropped;
  IF n > 0 THEN
    RAISE EXCEPTION '% column-level grant(s) exist in public; the rollback could not restore them; nothing changed', n;
  END IF;
END $$;

INSERT INTO public._rollback_acl_20261217 (kind, name, acl)
SELECT 'table', c.relname, coalesce(c.relacl, acldefault('r', c.relowner))::text
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND (has_table_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
    OR has_table_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN'))
ON CONFLICT (kind, name) DO NOTHING;

INSERT INTO public._rollback_acl_20261217 (kind, name, acl)
SELECT 'sequence', s.relname, coalesce(s.relacl, acldefault('s', s.relowner))::text
FROM (SELECT c.oid, c.relname, c.relacl, c.relowner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'S' OFFSET 0) s
WHERE has_sequence_privilege('anon', s.oid, 'USAGE, SELECT, UPDATE')
   OR has_sequence_privilege('authenticated', s.oid, 'USAGE, SELECT, UPDATE')
ON CONFLICT (kind, name) DO NOTHING;

INSERT INTO public._rollback_acl_20261217 (kind, name, acl)
SELECT 'function', format('public.%I(%s)', p.proname, oidvectortypes(p.proargtypes)),
       coalesce(p.proacl, acldefault('f', p.proowner))::text
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  AND EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
              WHERE a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
ON CONFLICT (kind, name) DO NOTHING;

INSERT INTO public._rollback_acl_20261217 (kind, name, acl)
SELECT 'default', t.objtype, (SELECT d.defaclacl::text FROM pg_default_acl d
                              WHERE d.defaclrole = 'postgres'::regrole AND d.defaclnamespace = 'public'::regnamespace
                                AND d.defaclobjtype = t.objtype::"char")
FROM (VALUES ('r'), ('S'), ('f')) t(objtype)
ON CONFLICT (kind, name) DO NOTHING;

INSERT INTO public._rollback_acl_20261217 (kind, name, acl)
SELECT 'default_global', 'f', (SELECT d.defaclacl::text FROM pg_default_acl d
                               WHERE d.defaclrole = 'postgres'::regrole AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f')
ON CONFLICT (kind, name) DO NOTHING;

-- The copy must be usable by the rollback: only the 26 audited tables and ac_asset_code_seq, every saved anon,
-- authenticated and PUBLIC entry granted by postgres (the rollback can only re-grant those), closed to the API roles.
DO $$
DECLARE
  bad text;
  r text;
  expected text[] := ARRAY['ac_assets', 'ac_brands', 'ac_model_variants', 'ac_models', 'activity_logs', 'amc_assets',
    'amc_contracts', 'amc_plans', 'amc_quotation_email_deliveries', 'customer_sites', 'customers',
    'inventory_transactions', 'notifications', 'parts', 'payment_transactions', 'payments', 'profiles',
    'service_assignments', 'service_parts', 'service_report_assets', 'service_report_items', 'service_reports',
    'service_requests', 'service_schedules', 'staff', 'technicians'];
BEGIN
  SELECT string_agg(name, ', ') INTO bad FROM public._rollback_acl_20261217
  WHERE kind = 'table' AND name <> ALL (expected);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Open to anon/authenticated but not one of the 26 audited tables: %; review first; nothing changed', bad;
  END IF;
  SELECT string_agg(name, ', ') INTO bad FROM public._rollback_acl_20261217
  WHERE kind = 'sequence' AND name <> 'ac_asset_code_seq';
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected open sequence(s): %; review first; nothing changed', bad;
  END IF;
  SELECT string_agg(s.kind || ' ' || s.name, ', ') INTO bad
  FROM public._rollback_acl_20261217 s, aclexplode(s.acl::aclitem[]) a
  WHERE s.kind IN ('table', 'sequence', 'function') AND s.acl IS NOT NULL
    AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
    AND pg_get_userbyid(a.grantor) <> current_user;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Access granted by another role (cannot be revoked or restored by %): %; nothing changed', current_user, bad;
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_table_privilege(r, 'public._rollback_acl_20261217', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN') THEN
      RAISE EXCEPTION 'Saved access copy is open to %; nothing changed', r;
    END IF;
  END LOOP;
END $$;

-- 2.-4. Close.
DO $$
DECLARE s record;
BEGIN
  FOR s IN SELECT name FROM public._rollback_acl_20261217 WHERE kind = 'table' AND to_regclass('public.' || quote_ident(name)) IS NOT NULL LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', s.name);
  END LOOP;
  FOR s IN SELECT name FROM public._rollback_acl_20261217 WHERE kind = 'sequence' AND to_regclass('public.' || quote_ident(name)) IS NOT NULL LOOP
    EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM anon, authenticated', s.name);
  END LOOP;
  FOR s IN SELECT name FROM public._rollback_acl_20261217 WHERE kind = 'function' AND to_regprocedure(name) IS NOT NULL LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', s.name);
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', s.name);
  END LOOP;
  -- Only where authenticated could call it before (directly or through PUBLIC): never add access that was not there.
  IF EXISTS (SELECT 1 FROM public._rollback_acl_20261217 g, aclexplode(g.acl::aclitem[]) a
             WHERE g.kind = 'function' AND g.name = 'public.get_user_role(uuid)'
               AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) = 'authenticated')) THEN
    GRANT EXECUTE ON FUNCTION public.get_user_role(uuid) TO authenticated;
  END IF;
END $$;

-- 5. Defaults for later objects created by postgres in public.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- 6. End state. Any failure: the transaction stops and nothing above is kept.
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO bad
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND (has_table_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
      OR has_table_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
      OR has_any_column_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
      OR has_any_column_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Still open to anon/authenticated: %; nothing changed', bad; END IF;

  SELECT string_agg(s.relname, ', ') INTO bad
  FROM (SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'S' OFFSET 0) s
  WHERE has_sequence_privilege('anon', s.oid, 'USAGE, SELECT, UPDATE')
     OR has_sequence_privilege('authenticated', s.oid, 'USAGE, SELECT, UPDATE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Sequence still open to anon/authenticated: %; nothing changed', bad; END IF;

  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO bad
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    AND (has_function_privilege('anon', p.oid, 'EXECUTE')
      OR (has_function_privilege('authenticated', p.oid, 'EXECUTE') AND p.oid IS DISTINCT FROM to_regprocedure('public.get_user_role(uuid)')));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Function still executable by anon/authenticated: %; nothing changed', bad; END IF;

  IF EXISTS (SELECT 1 FROM public._rollback_acl_20261217 g, aclexplode(g.acl::aclitem[]) a
             WHERE g.kind = 'function' AND g.name = 'public.get_user_role(uuid)'
               AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) = 'authenticated'))
     AND NOT has_function_privilege('authenticated', to_regprocedure('public.get_user_role(uuid)'), 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated lost EXECUTE on get_user_role (storage rules need it); nothing changed';
  END IF;

  -- service_role keeps everything it had on the changed objects.
  SELECT string_agg(s.name, ', ') INTO bad FROM public._rollback_acl_20261217 s
  WHERE s.kind = 'table' AND to_regclass('public.' || quote_ident(s.name)) IS NOT NULL
    AND NOT has_table_privilege('service_role', 'public.' || quote_ident(s.name), 'SELECT, INSERT, UPDATE, DELETE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'service_role lacks table access on: %; nothing changed', bad; END IF;
  SELECT string_agg(s.name, ', ') INTO bad FROM public._rollback_acl_20261217 s
  WHERE s.kind = 'sequence' AND to_regclass('public.' || quote_ident(s.name)) IS NOT NULL
    AND NOT has_sequence_privilege('service_role', 'public.' || quote_ident(s.name), 'USAGE, UPDATE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'service_role lacks sequence access on: %; nothing changed', bad; END IF;
  SELECT string_agg(s.name, ', ') INTO bad FROM public._rollback_acl_20261217 s
  WHERE s.kind = 'function' AND to_regprocedure(s.name) IS NOT NULL
    AND NOT has_function_privilege('service_role', to_regprocedure(s.name), 'EXECUTE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'service_role cannot execute: %; nothing changed', bad; END IF;

  SELECT string_agg(d.defaclobjtype::text, ', ') INTO bad
  FROM pg_default_acl d, aclexplode(d.defaclacl) a
  WHERE d.defaclrole = 'postgres'::regrole AND d.defaclnamespace = 'public'::regnamespace
    AND a.grantee <> 0 AND pg_get_userbyid(a.grantee) IN ('anon', 'authenticated');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'postgres default privileges in public still grant anon/authenticated (%); nothing changed', bad; END IF;

  -- New functions created by postgres in any schema: no PUBLIC EXECUTE (effective global default, built-in if no entry).
  IF EXISTS (SELECT 1 FROM aclexplode(coalesce(
               (SELECT d.defaclacl FROM pg_default_acl d
                WHERE d.defaclrole = 'postgres'::regrole AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f'),
               acldefault('f', 'postgres'::regrole))) a
             WHERE a.grantee = 0) THEN
    RAISE EXCEPTION 'New functions created by postgres would still be executable by PUBLIC; nothing changed';
  END IF;
END $$;
