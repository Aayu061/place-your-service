-- STAGING ONLY (eqhnaarawjbnjikajfpz). Never run on live. Everything is rolled back.
-- Checks migration 20261218000000_seller_users.sql (S14 R2.1 Task 1: seller_users, its five functions, role separation).
--   R21DB-01 .. 06  no direct write or read access: service_role (INSERT, UPDATE, DELETE, TRUNCATE), anon, authenticated
--   R21DB-07 .. 11  the five functions: SECURITY DEFINER, empty search_path, owner postgres, EXECUTE for service_role only
--   R21DB-12 .. 19  add_seller_user: a table on the search_path cannot capture it, success, every refusal, re-invite after revoke
--   R21DB-20 .. 23  role-separation triggers (both ways, revoked membership) and the insert guard
--   R21DB-24 .. 27  revoke / reissue end the person's auth.sessions rows; mark_seller_password_changed; seller_session_check
--   R21DB-28 .. 30  RLS, the activity_logs columns, the ESS_WEB scope
-- The people are fixture rows in auth.users and profiles (made here, as postgres, and undone by the final ROLLBACK), and so are
-- the auth.sessions rows. The test runs as postgres.
--
-- Run: node server/scripts/run-staging-sql-test.cjs supabase/tests/seller_users.staging.sql --prelude supabase/migrations/20261218000000_seller_users.sql
-- Output: rows (test, result PASS / FAIL). The runner fails on any FAIL or SKIP, or if the row count differs from the line below.
-- expect-rows: 30

BEGIN;
CREATE TEMP TABLE r (test text, result text);
GRANT ALL ON r TO anon, authenticated, service_role;

-- True if running p_sql raises an error with SQLSTATE p_state (and, if given, a message matching p_like).
-- Isolated: whatever p_sql did (including a change that wrongly succeeded) is always rolled back, so a failing probe cannot
-- change what later rows see. p_sql may start with SET LOCAL ROLE ...; (undone with the rest).
CREATE FUNCTION pg_temp.raises(p_sql text, p_state text, p_like text DEFAULT '%') RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  BEGIN
    BEGIN
      EXECUTE p_sql;
      v_ok := false;
    EXCEPTION WHEN OTHERS THEN
      v_ok := (SQLSTATE = p_state AND SQLERRM LIKE p_like);
    END;
    RAISE EXCEPTION 'probe done' USING ERRCODE = 'R2P01';
  EXCEPTION WHEN SQLSTATE 'R2P01' THEN
    RETURN v_ok;
  END;
END;
$$;
-- True if running p_sql raises no error (its changes stay). An error undoes the statement, including a SET LOCAL ROLE in it.
CREATE FUNCTION pg_temp.works(p_sql text) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  RETURN true;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;
-- Value of a one-value query, read with a fresh snapshot (a plain subquery in the same statement would not see changes
-- made by pg_temp.works).
CREATE FUNCTION pg_temp.val(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  EXECUTE p_sql INTO v;
  RETURN v;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- Fixed ids: person n (0 = the actor), seller n, session n.
CREATE FUNCTION pg_temp.p(n int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '21000000-0000-0000-0000-' || lpad(n::text, 12, '0') $$;
CREATE FUNCTION pg_temp.sl(n int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '21000000-0000-0000-5e11-' || lpad(n::text, 12, '0') $$;
CREATE FUNCTION pg_temp.se(n int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '21000000-0000-0000-5e55-' || lpad(n::text, 12, '0') $$;
-- Statement texts that call the functions as service_role (the API's role).
CREATE FUNCTION pg_temp.add(p_seller int, p_person int, p_role text DEFAULT 'MEMBER') RETURNS text LANGUAGE sql AS $$
  SELECT format('SET LOCAL ROLE service_role; SELECT public.add_seller_user(%L, %L, %L, %L); RESET ROLE',
                pg_temp.sl(p_seller), pg_temp.p(p_person), p_role, pg_temp.p(0)) $$;
CREATE FUNCTION pg_temp.revoke_sql(p_person int) RETURNS text LANGUAGE sql AS $$
  SELECT format('SET LOCAL ROLE service_role; SELECT public.revoke_seller_user((SELECT id FROM public.seller_users WHERE profile_id = %L AND revoked_at IS NULL), %L); RESET ROLE',
                pg_temp.p(p_person), pg_temp.p(0)) $$;
CREATE FUNCTION pg_temp.reissue_sql(p_person int, p_expires text) RETURNS text LANGUAGE sql AS $$
  SELECT format('SET LOCAL ROLE service_role; SELECT public.reissue_seller_access((SELECT id FROM public.seller_users WHERE profile_id = %L AND revoked_at IS NULL), %L, %L); RESET ROLE',
                pg_temp.p(p_person), pg_temp.p(0), p_expires) $$;
-- Number of rows in public.seller_users for a person (active only, or all).
CREATE FUNCTION pg_temp.n_rows(p_person int, p_active_only boolean) RETURNS text LANGUAGE sql AS $$
  SELECT count(*)::text FROM public.seller_users WHERE profile_id = pg_temp.p(p_person)::uuid AND (NOT p_active_only OR revoked_at IS NULL) $$;
-- Number of seller_users rows matching a condition (read with a fresh snapshot, see val).
CREATE FUNCTION pg_temp.cnt(p_where text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.val('SELECT count(*) FROM public.seller_users WHERE ' || p_where) $$;
CREATE FUNCTION pg_temp.n_sessions(p_person int) RETURNS text LANGUAGE sql AS $$
  SELECT count(*)::text FROM auth.sessions WHERE user_id = pg_temp.p(p_person)::uuid $$;
-- A function as the migration must leave it: SECURITY DEFINER, empty search_path, owner postgres, EXECUTE for service_role only.
CREATE FUNCTION pg_temp.fn_ok(p_sig text) RETURNS boolean LANGUAGE sql AS $$
  SELECT count(*) = 1 FROM pg_proc f
   WHERE f.oid = to_regprocedure(p_sig)
     AND f.prosecdef
     AND f.proconfig = ARRAY['search_path=""']
     AND pg_get_userbyid(f.proowner) = 'postgres'
     AND has_function_privilege('service_role', f.oid, 'EXECUTE')
     AND NOT has_function_privilege('anon', f.oid, 'EXECUTE')
     AND NOT has_function_privilege('authenticated', f.oid, 'EXECUTE')
     AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) a WHERE a.grantee = 0) $$;

-- Fixtures: 16 people (0 = the actor), 5 sellers (1 ACTIVE, 2 ACTIVE, 3 SUSPENDED, 4 ACTIVE, 5 ACTIVE), and auth sessions.
INSERT INTO auth.users (id, email)
SELECT pg_temp.p(n)::uuid, 'r21db-' || n || '@example.invalid' FROM generate_series(0, 15) n;
INSERT INTO public.profiles (id, full_name, email)
SELECT pg_temp.p(n)::uuid, 'R21 test ' || n, 'r21db-' || n || '@example.invalid' FROM generate_series(0, 15) n
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.sellers (id, seller_code, legal_name, status) VALUES
  (pg_temp.sl(1)::uuid, 'R21A', 'R21 seller A', 'ACTIVE'),
  (pg_temp.sl(2)::uuid, 'R21B', 'R21 seller B', 'ACTIVE'),
  (pg_temp.sl(3)::uuid, 'R21S', 'R21 suspended seller', 'SUSPENDED'),
  (pg_temp.sl(4)::uuid, 'R21C', 'R21 seller C', 'ACTIVE'),
  (pg_temp.sl(5)::uuid, 'R21D', 'R21 seller D', 'ACTIVE');
-- Sessions: 1, 2 = person 11; 3 = person 12; 4 = person 13 (fresh); 5 = person 13 (two hours old); 6 = person 14.
INSERT INTO auth.sessions (id, user_id, created_at, updated_at) VALUES
  (pg_temp.se(1)::uuid, pg_temp.p(11)::uuid, now(), now()),
  (pg_temp.se(2)::uuid, pg_temp.p(11)::uuid, now(), now()),
  (pg_temp.se(3)::uuid, pg_temp.p(12)::uuid, now(), now()),
  (pg_temp.se(4)::uuid, pg_temp.p(13)::uuid, now(), now()),
  (pg_temp.se(5)::uuid, pg_temp.p(13)::uuid, now() - interval '2 hours', now() - interval '2 hours'),
  (pg_temp.se(6)::uuid, pg_temp.p(14)::uuid, now(), now());

-- ===== No direct access (R21DB-01 .. 06)
INSERT INTO r
SELECT 'R21DB-01 service_role cannot INSERT into seller_users',
       CASE WHEN pg_temp.raises(format('SET LOCAL ROLE service_role; INSERT INTO public.seller_users (seller_id, profile_id, role, granted_by) VALUES (%L, %L, %L, %L)',
                                       pg_temp.sl(1), pg_temp.p(10), 'MEMBER', pg_temp.p(0)), '42501')
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-02 service_role cannot UPDATE seller_users',
       CASE WHEN pg_temp.raises('SET LOCAL ROLE service_role; UPDATE public.seller_users SET must_change_password = false', '42501')
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-03 service_role cannot DELETE from seller_users',
       CASE WHEN pg_temp.raises('SET LOCAL ROLE service_role; DELETE FROM public.seller_users', '42501')
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-04 service_role cannot TRUNCATE seller_users',
       CASE WHEN pg_temp.raises('SET LOCAL ROLE service_role; TRUNCATE public.seller_users', '42501')
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-05 anon cannot SELECT from seller_users',
       CASE WHEN pg_temp.raises('SET LOCAL ROLE anon; SELECT count(*) FROM public.seller_users', '42501')
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-06 authenticated cannot SELECT from seller_users',
       CASE WHEN pg_temp.raises('SET LOCAL ROLE authenticated; SELECT count(*) FROM public.seller_users', '42501')
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== The five functions (R21DB-07 .. 11)
INSERT INTO r
SELECT 'R21DB-07 add_seller_user: SECURITY DEFINER, search_path "", owner postgres, EXECUTE for service_role only',
       CASE WHEN pg_temp.fn_ok('public.add_seller_user(uuid, uuid, text, uuid)') THEN 'PASS' ELSE 'FAIL' END;
INSERT INTO r
SELECT 'R21DB-08 revoke_seller_user: SECURITY DEFINER, search_path "", owner postgres, EXECUTE for service_role only',
       CASE WHEN pg_temp.fn_ok('public.revoke_seller_user(uuid, uuid)') THEN 'PASS' ELSE 'FAIL' END;
INSERT INTO r
SELECT 'R21DB-09 reissue_seller_access: SECURITY DEFINER, search_path "", owner postgres, EXECUTE for service_role only',
       CASE WHEN pg_temp.fn_ok('public.reissue_seller_access(uuid, uuid, timestamptz)') THEN 'PASS' ELSE 'FAIL' END;
INSERT INTO r
SELECT 'R21DB-10 seller_session_check: SECURITY DEFINER, search_path "", owner postgres, EXECUTE for service_role only',
       CASE WHEN pg_temp.fn_ok('public.seller_session_check(uuid, uuid)') THEN 'PASS' ELSE 'FAIL' END;
INSERT INTO r
SELECT 'R21DB-11 mark_seller_password_changed: SECURITY DEFINER, search_path "", owner postgres, EXECUTE for service_role only',
       CASE WHEN pg_temp.fn_ok('public.mark_seller_password_changed(uuid)') THEN 'PASS' ELSE 'FAIL' END;

-- ===== add_seller_user (R21DB-12 .. 19)
-- R21DB-12: a seller_users table first on the caller's search_path is not used (the insert goes to public.seller_users)
CREATE SCHEMA evil;
CREATE TABLE evil.seller_users (LIKE public.seller_users INCLUDING DEFAULTS);
GRANT USAGE ON SCHEMA evil TO service_role;
GRANT ALL ON TABLE evil.seller_users TO service_role;
INSERT INTO r
SELECT 'R21DB-12 add_seller_user ignores a seller_users table first on the caller''s search_path',
       CASE WHEN pg_temp.works('SET LOCAL ROLE service_role; SET LOCAL search_path = evil, public; '
                               || format('SELECT public.add_seller_user(%L, %L, %L, %L)', pg_temp.sl(5), pg_temp.p(15), 'MEMBER', pg_temp.p(0))
                               || '; RESET search_path; RESET ROLE')
             AND pg_temp.val('SELECT count(*) FROM evil.seller_users') = '0'
             AND pg_temp.n_rows(15, true) = '1'
       THEN 'PASS' ELSE 'FAIL' END;
RESET search_path;
RESET ROLE;

INSERT INTO r
SELECT 'R21DB-13 add_seller_user adds an owner to an ACTIVE seller, with first-access flags set',
       CASE WHEN pg_temp.works(pg_temp.add(1, 1, 'OWNER'))
             AND pg_temp.cnt(format('profile_id = %L AND seller_id = %L AND role = ''OWNER'' AND granted_by = %L AND revoked_at IS NULL AND must_change_password',
                                    pg_temp.p(1), pg_temp.sl(1), pg_temp.p(0))) = '1'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-14 a SUSPENDED seller is refused: SELLER_NOT_ACTIVE',
       CASE WHEN pg_temp.raises(pg_temp.add(3, 2), 'P0001', 'SELLER_NOT_ACTIVE%') AND pg_temp.n_rows(2, false) = '0'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-15 a 4th active user is refused: SELLER_USER_LIMIT',
       CASE WHEN pg_temp.works(pg_temp.add(2, 3)) AND pg_temp.works(pg_temp.add(2, 4)) AND pg_temp.works(pg_temp.add(2, 5))
             AND pg_temp.raises(pg_temp.add(2, 6), 'P0001', 'SELLER_USER_LIMIT%') AND pg_temp.n_rows(6, false) = '0'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO public.staff (profile_id, role, is_active) VALUES (pg_temp.p(7)::uuid, 'STAFF', true);
INSERT INTO r
SELECT 'R21DB-16 a person with an active staff row is refused: PERSON_IS_STAFF',
       CASE WHEN pg_temp.raises(pg_temp.add(1, 7), 'P0001', 'PERSON_IS_STAFF%') AND pg_temp.n_rows(7, false) = '0'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO public.app_role_grants (profile_id, role, granted_by) VALUES (pg_temp.p(8)::uuid, 'ESS_STAFF', pg_temp.p(0)::uuid);
INSERT INTO r
SELECT 'R21DB-17 a person with an active ESS role is refused: PERSON_HAS_ESS_ROLE',
       CASE WHEN pg_temp.raises(pg_temp.add(1, 8), 'P0001', 'PERSON_HAS_ESS_ROLE%') AND pg_temp.n_rows(8, false) = '0'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-18 a person who is an active seller user elsewhere is refused: PERSON_IS_SELLER_USER',
       CASE WHEN pg_temp.raises(pg_temp.add(4, 1), 'P0001', 'PERSON_IS_SELLER_USER%') AND pg_temp.n_rows(1, true) = '1'
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-19 a revoked person can be invited again: the old row stays, a new active row is added',
       CASE WHEN pg_temp.works(pg_temp.revoke_sql(1))
             AND pg_temp.n_rows(1, true) = '0'
             AND pg_temp.works(pg_temp.add(1, 1))
             AND pg_temp.n_rows(1, true) = '1' AND pg_temp.n_rows(1, false) = '2'
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== Role separation (R21DB-20 .. 23)
INSERT INTO r
SELECT 'R21DB-20 a staff row for an active seller user is refused: PERSON_IS_SELLER_USER',
       CASE WHEN pg_temp.raises(format('INSERT INTO public.staff (profile_id, role, is_active) VALUES (%L, %L, true)', pg_temp.p(1), 'STAFF'),
                                'P0001', 'PERSON_IS_SELLER_USER%')
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-21 an ESS role for an active seller user is refused: PERSON_IS_SELLER_USER',
       CASE WHEN pg_temp.raises(format('INSERT INTO public.app_role_grants (profile_id, role) VALUES (%L, %L)', pg_temp.p(1), 'ESS_STAFF'),
                                'P0001', 'PERSON_IS_SELLER_USER%')
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-22 a revoked seller membership blocks neither a staff row nor an ESS role',
       CASE WHEN pg_temp.works(pg_temp.add(1, 9)) AND pg_temp.works(pg_temp.revoke_sql(9))
             AND pg_temp.works(format('INSERT INTO public.staff (profile_id, role, is_active) VALUES (%L, %L, true)', pg_temp.p(9), 'STAFF'))
             AND pg_temp.works(format('INSERT INTO public.app_role_grants (profile_id, role) VALUES (%L, %L)', pg_temp.p(9), 'ESS_STAFF'))
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-23 an INSERT into seller_users without add_seller_user is refused even for postgres: USE_ADD_SELLER_USER',
       CASE WHEN pg_temp.raises(format('INSERT INTO public.seller_users (seller_id, profile_id, role, granted_by) VALUES (%L, %L, %L, %L)',
                                       pg_temp.sl(1), pg_temp.p(10), 'MEMBER', pg_temp.p(0)), 'P0001', 'USE_ADD_SELLER_USER%')
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== Sessions and the password flag (R21DB-24 .. 27)
-- Person 11 and person 12 become seller C's users; their membership starts a day back so a move forward is visible. The whole
-- file is one transaction, so now() is its start: a stamp later than now() proves clock_timestamp() (ruling R-23).
SELECT pg_temp.works(pg_temp.add(4, 11));
SELECT pg_temp.works(pg_temp.add(4, 12));
SELECT pg_temp.works(pg_temp.add(4, 13));
UPDATE public.seller_users SET sessions_valid_after = now() - interval '1 day' WHERE profile_id = pg_temp.p(11)::uuid;
INSERT INTO r
SELECT 'R21DB-24 revoke_seller_user moves sessions_valid_after forward (past the transaction start: clock_timestamp after the DELETE) and deletes only that person''s auth sessions',
       CASE WHEN pg_temp.n_sessions(11) = '2' AND pg_temp.n_sessions(12) = '1'
             AND pg_temp.works(pg_temp.revoke_sql(11))
             AND pg_temp.n_sessions(11) = '0' AND pg_temp.n_sessions(12) = '1' AND pg_temp.n_sessions(13) = '2'
             AND pg_temp.cnt(format('profile_id = %L AND revoked_at IS NOT NULL AND revoked_by = %L AND sessions_valid_after > now()',
                                    pg_temp.p(11), pg_temp.p(0))) = '1'
       THEN 'PASS' ELSE 'FAIL' END;

UPDATE public.seller_users SET must_change_password = false, access_expires_at = NULL,
       sessions_valid_after = now() - interval '1 day' WHERE profile_id = pg_temp.p(12)::uuid;
INSERT INTO r
SELECT 'R21DB-25 reissue_seller_access sets the flags and a new expiry, moves sessions_valid_after forward (past the transaction start) and deletes only that person''s auth sessions',
       CASE WHEN pg_temp.raises(format('SET LOCAL ROLE service_role; SELECT public.reissue_seller_access((SELECT id FROM public.seller_users WHERE profile_id = %L AND revoked_at IS NULL), %L, NULL)', pg_temp.p(12), pg_temp.p(0)), '22023', 'INVALID_EXPIRY%')
             AND pg_temp.works(pg_temp.reissue_sql(12, (now() + interval '24 hours')::text))
             AND pg_temp.n_sessions(12) = '0' AND pg_temp.n_sessions(13) = '2' AND pg_temp.n_sessions(14) = '1'
             AND pg_temp.cnt(format('profile_id = %L AND revoked_at IS NULL AND must_change_password AND access_expires_at > now() + interval ''23 hours'' AND access_expires_at < now() + interval ''25 hours'' AND sessions_valid_after > now()',
                                    pg_temp.p(12))) = '1'
       THEN 'PASS' ELSE 'FAIL' END;

SELECT pg_temp.works(pg_temp.add(1, 14));
UPDATE public.seller_users SET access_expires_at = now() + interval '1 hour' WHERE profile_id = pg_temp.p(14)::uuid;
INSERT INTO r
SELECT 'R21DB-26 mark_seller_password_changed clears must_change_password and access_expires_at',
       CASE WHEN pg_temp.cnt(format('profile_id = %L AND must_change_password AND access_expires_at IS NOT NULL', pg_temp.p(14))) = '1'
             AND pg_temp.works(format('SET LOCAL ROLE service_role; SELECT public.mark_seller_password_changed(%L); RESET ROLE', pg_temp.p(14)))
             AND pg_temp.cnt(format('profile_id = %L AND revoked_at IS NULL AND NOT must_change_password AND access_expires_at IS NULL', pg_temp.p(14))) = '1'
       THEN 'PASS' ELSE 'FAIL' END;

-- Person 13: membership valid from an hour ago. Session 4 is new (OK), session 5 is two hours old (STALE), session 6 is person 14's.
UPDATE public.seller_users SET sessions_valid_after = now() - interval '1 hour' WHERE profile_id = pg_temp.p(13)::uuid AND revoked_at IS NULL;
INSERT INTO r
SELECT 'R21DB-27 seller_session_check: own fresh session OK; missing or another person''s session NO_SESSION; session older than sessions_valid_after STALE_SESSION',
       CASE WHEN pg_temp.val(format('SELECT public.seller_session_check(%L, %L)', pg_temp.p(13), pg_temp.se(4))) = 'OK'
             AND pg_temp.val(format('SELECT public.seller_session_check(%L, %L)', pg_temp.p(13), '21000000-0000-0000-5e55-0000000000ff')) = 'NO_SESSION'
             AND pg_temp.val(format('SELECT public.seller_session_check(%L, %L)', pg_temp.p(13), pg_temp.se(6))) = 'NO_SESSION'
             AND pg_temp.val(format('SELECT public.seller_session_check(%L, %L)', pg_temp.p(13), pg_temp.se(5))) = 'STALE_SESSION'
       THEN 'PASS' ELSE 'FAIL' END;
RESET ROLE;

-- ===== RLS, audit columns, scope (R21DB-28 .. 30)
INSERT INTO r
SELECT 'R21DB-28 seller_users has row level security on and no policy',
       CASE WHEN (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.seller_users'::regclass)
             AND (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'seller_users') = 0
       THEN 'PASS' ELSE 'FAIL' END;

INSERT INTO r
SELECT 'R21DB-29 activity_logs has actor_kind (checked) and seller_id (foreign key); both optional',
       CASE WHEN (SELECT count(*) FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'activity_logs' AND is_nullable = 'YES'
                     AND ((column_name = 'actor_kind' AND data_type = 'text') OR (column_name = 'seller_id' AND data_type = 'uuid'))) = 2
             AND pg_temp.works($q$INSERT INTO public.activity_logs (action, entity_type) VALUES ('r21 old style', 'test')$q$)
             AND pg_temp.works(format($q$INSERT INTO public.activity_logs (action, entity_type, actor_kind, seller_id) VALUES ('r21 seller', 'test', 'SELLER', %L)$q$, pg_temp.sl(1)))
             AND pg_temp.raises($q$INSERT INTO public.activity_logs (action, entity_type, actor_kind) VALUES ('r21 bad', 'test', 'BOGUS')$q$, '23514')
             AND pg_temp.raises($q$INSERT INTO public.activity_logs (action, entity_type, seller_id) VALUES ('r21 bad', 'test', '21000000-0000-0000-5e11-0000000000ff')$q$, '23503')
       THEN 'PASS' ELSE 'FAIL' END;

-- The migration's scope statement is run once more here: it must leave the scope exactly once.
INSERT INTO r
SELECT 'R21DB-30 ESS_WEB has the scope seller:access exactly once (also after the migration statement runs again)',
       CASE WHEN pg_temp.works($q$UPDATE public.integration_clients SET scopes = array_append(scopes, 'seller:access')
                                    WHERE client_code = 'ESS_WEB' AND NOT ('seller:access' = ANY (scopes))$q$)
             AND (SELECT count(*) FROM public.integration_clients c, unnest(c.scopes) s
                   WHERE c.client_code = 'ESS_WEB' AND s = 'seller:access') = 1
       THEN 'PASS' ELSE 'FAIL' END;

SELECT test, result FROM r ORDER BY test;
ROLLBACK;
