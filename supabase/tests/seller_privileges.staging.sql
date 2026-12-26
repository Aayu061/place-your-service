-- STAGING ONLY (eqhnaarawjbnjikajfpz). Never run on live. Everything is rolled back.
-- S14 R2.5, F10-03: what the two API roles (anon = the public key, authenticated = any signed-in person, so also a seller)
-- may do, read from the catalogue. No table is read or written and no function of the project is called.
-- The only function a signed-in person may call is get_user_role(uuid) (the storage rules need it; it answers only about
-- the caller).
-- The last two rows are the control: a table and a function opened on purpose inside this transaction must be found by the
-- same questions, so the other rows can fail.
--
-- Run: node server/scripts/run-staging-sql-test.cjs supabase/tests/seller_privileges.staging.sql
-- N/A only for functions that belong to an extension (pg_trgm and so on: they hold no data of the project), and for an open
-- schema (then the table and function rights alone protect the data).
-- expect-rows: 19

BEGIN;
CREATE TEMP TABLE r (n serial, test text, result text);

CREATE FUNCTION pg_temp.open_tables(who text) RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND (has_table_privilege(who, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
      OR has_any_column_privilege(who, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))
$$;
CREATE FUNCTION pg_temp.open_sequences(who text) RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(s.relname, ', ') FROM (SELECT c.oid, c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'S' OFFSET 0) s
  WHERE has_sequence_privilege(who, s.oid, 'USAGE, SELECT, UPDATE')
$$;
CREATE FUNCTION pg_temp.open_functions(who text, of_extension boolean) RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.proname) FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace AND has_function_privilege(who, p.oid, 'EXECUTE')
    AND p.oid IS DISTINCT FROM CASE WHEN who = 'authenticated' THEN to_regprocedure('public.get_user_role(uuid)') END
    AND of_extension = EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
$$;
CREATE FUNCTION pg_temp.say(test text, found text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO r (test, result) VALUES (test || coalesce(': ' || found, ''), CASE WHEN found IS NULL THEN 'PASS' ELSE 'FAIL' END)
$$;

INSERT INTO r (test, result) SELECT 'the catalogue shows the project (' || count(*) || ' tables and views in public)', CASE WHEN count(*) > 50 THEN 'PASS' ELSE 'FAIL' END
FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f');

SELECT pg_temp.say(who || ': no right on any table, view or column in public', pg_temp.open_tables(who)) FROM unnest(ARRAY['anon', 'authenticated']) who;
SELECT pg_temp.say(who || ': no right on any sequence in public', pg_temp.open_sequences(who)) FROM unnest(ARRAY['anon', 'authenticated']) who;
SELECT pg_temp.say('anon: may call no function of the project', pg_temp.open_functions('anon', false));
SELECT pg_temp.say('authenticated: may call no function of the project but get_user_role(uuid)', pg_temp.open_functions('authenticated', false));
INSERT INTO r (test, result) SELECT 'authenticated: get_user_role(uuid) is there and callable, and not for anon',
  CASE WHEN has_function_privilege('authenticated', to_regprocedure('public.get_user_role(uuid)'), 'EXECUTE')
        AND NOT has_function_privilege('anon', to_regprocedure('public.get_user_role(uuid)'), 'EXECUTE') THEN 'PASS' ELSE 'FAIL' END;
INSERT INTO r (test, result) SELECT who || ': extension functions callable in public' || coalesce(': ' || left(f, 200), ': none'), CASE WHEN f IS NULL THEN 'PASS' ELSE 'N/A' END
FROM (SELECT who, pg_temp.open_functions(who, true) f FROM unnest(ARRAY['anon', 'authenticated']) who) x;
SELECT pg_temp.say(who || ': may create nothing in public', CASE WHEN has_schema_privilege(who, 'public', 'CREATE') THEN 'CREATE' END) FROM unnest(ARRAY['anon', 'authenticated']) who;
INSERT INTO r (test, result) SELECT who || ': the schema public itself is ' || CASE WHEN u THEN 'open' ELSE 'closed (the first door)' END, CASE WHEN u THEN 'N/A' ELSE 'PASS' END
FROM (SELECT who, has_schema_privilege(who, 'public', 'USAGE') u FROM unnest(ARRAY['anon', 'authenticated']) who) x;
-- What postgres makes later is closed too: tried with new objects that get no GRANT. (The list of default rights cannot show it:
-- the right of everybody to call a new function is built in and has no row there.)
CREATE TABLE public.r25te_later (id int);
CREATE SEQUENCE public.r25te_later_seq;
CREATE FUNCTION public.r25te_later_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
SELECT pg_temp.say('a new table without a grant is closed to both roles', (SELECT string_agg(who, ', ') FROM unnest(ARRAY['anon', 'authenticated']) who WHERE pg_temp.open_tables(who) LIKE '%r25te_later%'));
SELECT pg_temp.say('a new sequence without a grant is closed to both roles', (SELECT string_agg(who, ', ') FROM unnest(ARRAY['anon', 'authenticated']) who WHERE pg_temp.open_sequences(who) LIKE '%r25te_later%'));
SELECT pg_temp.say('a new function without a grant is closed to both roles', (SELECT string_agg(who, ', ') FROM unnest(ARRAY['anon', 'authenticated']) who WHERE pg_temp.open_functions(who, false) LIKE '%r25te_later%'));

-- the control
CREATE TABLE public.r25te_probe (id int);
GRANT SELECT (id) ON public.r25te_probe TO authenticated;
CREATE FUNCTION public.r25te_probe_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
GRANT EXECUTE ON FUNCTION public.r25te_probe_fn() TO anon;
INSERT INTO r (test, result) SELECT 'control: an opened column is found', CASE WHEN pg_temp.open_tables('authenticated') LIKE '%r25te_probe%' THEN 'PASS' ELSE 'FAIL' END;
INSERT INTO r (test, result) SELECT 'control: an opened function is found', CASE WHEN pg_temp.open_functions('anon', false) LIKE '%r25te_probe_fn%' THEN 'PASS' ELSE 'FAIL' END;

SELECT test, result FROM r ORDER BY n;
ROLLBACK;
