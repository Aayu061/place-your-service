-- Undo 20261217000000_close_legacy_api_access.sql. Run as postgres (the Supabase SQL editor does). All or nothing.
--
-- Restores, from the copy the migration saved in public._rollback_acl_20261217, exactly the access THIS database had:
--   tables and sequences: anon and authenticated entries;
--   functions: PUBLIC, anon, authenticated and service_role entries (the migration added service_role explicitly);
--   postgres default privileges in public for tables, sequences and functions: anon and authenticated entries;
--   postgres global default for functions: the PUBLIC EXECUTE entry (built-in default when none was saved).
-- After each object it compares every entry (all roles, grantor, grant option) with the saved copy and aborts the whole
-- rollback on any difference. Then drops the copy and removes the migration's history row.

BEGIN;

DO $$
DECLARE
  s record;
  e record;
  diff bigint;
  objtype_kw text;
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Run this as postgres (now: %); nothing restored', current_user;
  END IF;
  IF to_regclass('public._rollback_acl_20261217') IS NULL THEN
    RAISE EXCEPTION 'No saved access list (public._rollback_acl_20261217 is missing); nothing restored';
  END IF;

  FOR s IN EXECUTE 'SELECT kind, name, acl FROM public._rollback_acl_20261217 ORDER BY kind, name' LOOP
    IF s.kind = 'table' OR s.kind = 'sequence' THEN
      IF to_regclass('public.' || quote_ident(s.name)) IS NULL THEN
        RAISE EXCEPTION '% public.% no longer exists; cannot restore it; nothing restored', s.kind, s.name;
      END IF;
      objtype_kw := upper(s.kind);
      EXECUTE format('REVOKE ALL ON %s public.%I FROM anon, authenticated', objtype_kw, s.name);
      FOR e IN SELECT pg_get_userbyid(a.grantee) AS grantee, pg_get_userbyid(a.grantor) AS grantor, a.privilege_type, a.is_grantable
               FROM aclexplode(s.acl::aclitem[]) a
               WHERE a.grantee <> 0 AND pg_get_userbyid(a.grantee) IN ('anon', 'authenticated') LOOP
        IF e.grantor <> current_user THEN
          RAISE EXCEPTION 'Saved % % on % was granted by %: cannot restore it exactly', e.privilege_type, e.grantee, s.name, e.grantor;
        END IF;
        EXECUTE format('GRANT %s ON %s public.%I TO %I%s', e.privilege_type, objtype_kw, s.name, e.grantee,
                       CASE WHEN e.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
      END LOOP;
      WITH now_set AS (
        SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable
        FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault(CASE WHEN s.kind = 'table' THEN 'r' ELSE 's' END::"char", c.relowner))) a
        WHERE c.oid = to_regclass('public.' || quote_ident(s.name))
      ), saved_set AS (
        SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable FROM aclexplode(s.acl::aclitem[]) a
      )
      SELECT (SELECT count(*) FROM (SELECT * FROM now_set EXCEPT SELECT * FROM saved_set) x)
           + (SELECT count(*) FROM (SELECT * FROM saved_set EXCEPT SELECT * FROM now_set) y) INTO diff;

    ELSIF s.kind = 'function' THEN
      IF to_regprocedure(s.name) IS NULL THEN
        RAISE EXCEPTION 'Function % no longer exists; cannot restore it; nothing restored', s.name;
      END IF;
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', s.name);
      FOR e IN SELECT a.grantee AS grantee_oid, pg_get_userbyid(a.grantee) AS grantee, pg_get_userbyid(a.grantor) AS grantor, a.is_grantable
               FROM aclexplode(s.acl::aclitem[]) a
               WHERE a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated', 'service_role') LOOP
        IF e.grantor <> current_user THEN
          RAISE EXCEPTION 'Saved EXECUTE for % on % was granted by %: cannot restore it exactly', e.grantee, s.name, e.grantor;
        END IF;
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', s.name,
                       CASE WHEN e.grantee_oid = 0 THEN 'PUBLIC' ELSE quote_ident(e.grantee) END,
                       CASE WHEN e.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
      END LOOP;
      WITH now_set AS (
        SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable
        FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        WHERE p.oid = to_regprocedure(s.name)
      ), saved_set AS (
        SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable FROM aclexplode(s.acl::aclitem[]) a
      )
      SELECT (SELECT count(*) FROM (SELECT * FROM now_set EXCEPT SELECT * FROM saved_set) x)
           + (SELECT count(*) FROM (SELECT * FROM saved_set EXCEPT SELECT * FROM now_set) y) INTO diff;

    ELSIF s.kind = 'default_global' THEN -- name = f: postgres's all-schema default for new functions
      -- The migration only removed PUBLIC EXECUTE; give it back if the saved effective default had it.
      EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC';
      IF EXISTS (SELECT 1 FROM aclexplode(coalesce(s.acl::aclitem[], acldefault('f', 'postgres'::regrole))) a WHERE a.grantee = 0) THEN
        EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC';
      END IF;
      WITH now_set AS (
        SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable
        FROM aclexplode(coalesce((SELECT d.defaclacl FROM pg_default_acl d
                                  WHERE d.defaclrole = 'postgres'::regrole AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f'),
                                 acldefault('f', 'postgres'::regrole))) a
      ), saved_set AS (
        SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable
        FROM aclexplode(coalesce(s.acl::aclitem[], acldefault('f', 'postgres'::regrole))) a
      )
      SELECT (SELECT count(*) FROM (SELECT * FROM now_set EXCEPT SELECT * FROM saved_set) x)
           + (SELECT count(*) FROM (SELECT * FROM saved_set EXCEPT SELECT * FROM now_set) y) INTO diff;

    ELSE -- 'default': name = r (tables), S (sequences), f (functions)
      objtype_kw := CASE s.name WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS' END;
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON %s FROM anon, authenticated', objtype_kw);
      FOR e IN SELECT pg_get_userbyid(a.grantee) AS grantee, a.privilege_type, a.is_grantable
               FROM aclexplode(coalesce(s.acl, '{}')::aclitem[]) a
               WHERE a.grantee <> 0 AND pg_get_userbyid(a.grantee) IN ('anon', 'authenticated') LOOP
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT %s ON %s TO %I%s',
                       e.privilege_type, objtype_kw, e.grantee, CASE WHEN e.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
      END LOOP;
      WITH now_set AS (
        SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable
        FROM pg_default_acl d, aclexplode(d.defaclacl) a
        WHERE d.defaclrole = 'postgres'::regrole AND d.defaclnamespace = 'public'::regnamespace
          AND d.defaclobjtype = s.name::"char"
      ), saved_set AS (
        SELECT a.grantee, a.grantor, a.privilege_type, a.is_grantable FROM aclexplode(coalesce(s.acl, '{}')::aclitem[]) a
      )
      SELECT (SELECT count(*) FROM (SELECT * FROM now_set EXCEPT SELECT * FROM saved_set) x)
           + (SELECT count(*) FROM (SELECT * FROM saved_set EXCEPT SELECT * FROM now_set) y) INTO diff;
    END IF;

    IF diff <> 0 THEN
      RAISE EXCEPTION 'Access on % % differs from the saved copy in % entries after restore; nothing restored', s.kind, s.name, diff;
    END IF;
  END LOOP;
END $$;

DROP TABLE public._rollback_acl_20261217;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261217000000';

COMMIT;
