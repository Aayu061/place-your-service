-- S14 R2.1: seller identity. Up to 3 user accounts per ACTIVE seller that can sign in to ESS-web /seller.
-- Rollback: supabase/rollback/20261218_seller_users_rollback.sql
-- Tests:    supabase/tests/seller_users.staging.sql (run with --prelude <this file>: inside the test's transaction, undone by
--           its ROLLBACK), server/scripts/seller-users-concurrency.staging.cjs, server/tests/sellerUsersMigration.test.ts
-- Safe to run twice. Additive: nothing here changes what the running API server does, so this runs on live BEFORE the new
-- API server is deployed. No BEGIN / COMMIT: the staging runner and the live paste file wrap it with the history row.
--
-- 1. public.seller_users: the API (service_role) can only READ it. Every write goes through four SECURITY DEFINER functions
--    (add_seller_user, revoke_seller_user, reissue_seller_access, mark_seller_password_changed); a fifth,
--    seller_session_check, is read-only. All five: owner postgres, empty search_path, every name schema-qualified, no
--    dynamic SQL, EXECUTE for service_role only. Since 16 Dec new functions are not executable by PUBLIC by default, so every
--    grant is written out below.
-- 2. Role separation: a person with an active staff row or an active ESS role (app_role_grants) can never be a seller user,
--    and the reverse. Both directions take the same per-person advisory lock, so two sessions that try it at the same moment
--    are serialized and the second sees the first one's row. This assumes READ COMMITTED (the API and PostgREST default): each
--    statement after the lock takes a fresh snapshot. Under REPEATABLE READ or SERIALIZABLE the waiter would not see the row.
-- 3. Ending a seller's sessions: revoke_seller_user and reissue_seller_access delete the person's rows in auth.sessions in the
--    same transaction (GoTrue refresh tokens belong to a session and are deleted with it). seller_session_check is the
--    per-request check the API calls with the access token's session_id. It needs SELECT and DELETE on auth.sessions for
--    postgres (checked on staging, 16 Dec); the live release guard re-checks that.
--    sessions_valid_after is stamped with clock_timestamp() AFTER the DELETE (not now(), the transaction start), so a session
--    that a sign-in commits while the DELETE runs is still older than the stamp. The service also gives the person a new
--    random password before reissue, so no later sign-in can use the old password.
-- 4. activity_logs gets actor_kind and seller_id (old rows stay NULL). ESS_WEB gets the scope seller:access.

-- ============================================================================
-- 1. Table
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.seller_users (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id           uuid NOT NULL REFERENCES public.profiles(id),
  seller_id            uuid NOT NULL REFERENCES public.sellers(id),
  role                 text NOT NULL CHECK (role IN ('OWNER', 'MEMBER')),
  granted_by           uuid NOT NULL REFERENCES public.profiles(id),
  granted_at           timestamptz NOT NULL DEFAULT now(),
  revoked_at           timestamptz,
  revoked_by           uuid REFERENCES public.profiles(id),
  must_change_password boolean NOT NULL DEFAULT true,
  access_expires_at    timestamptz,
  sessions_valid_after timestamptz NOT NULL DEFAULT now()
);
-- One active membership per person; one row per seller membership history stays.
CREATE UNIQUE INDEX IF NOT EXISTS uq_seller_users_active_profile
  ON public.seller_users (profile_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_seller_users_active_seller
  ON public.seller_users (seller_id) WHERE revoked_at IS NULL;

ALTER TABLE public.seller_users ENABLE ROW LEVEL SECURITY;  -- no policy on purpose: only service_role (which skips RLS) reads it

REVOKE ALL ON TABLE public.seller_users FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.seller_users FROM service_role;
REVOKE REFERENCES, TRIGGER, MAINTAIN ON TABLE public.seller_users FROM service_role;
GRANT SELECT ON TABLE public.seller_users TO service_role;

-- ============================================================================
-- 2. A direct INSERT is refused, whoever runs it (the table owner included): only add_seller_user sets the session setting.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.seller_users_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  IF current_setting('marketplace.via_add_seller_user', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'USE_ADD_SELLER_USER: add a seller user with public.add_seller_user' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.seller_users_insert_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_seller_users_insert_guard ON public.seller_users;
CREATE TRIGGER trg_seller_users_insert_guard
  BEFORE INSERT ON public.seller_users
  FOR EACH ROW EXECUTE FUNCTION public.seller_users_insert_guard();

-- ============================================================================
-- 3. Role separation: staff and ESS roles can never belong to a person with an active seller membership.
-- Both triggers take the lock add_seller_user takes and refuse only when the NEW row is active.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.staff_not_seller_user_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  IF NEW.is_active THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('role-membership:' || NEW.profile_id::text, 0));
    IF EXISTS (SELECT 1 FROM public.seller_users WHERE profile_id = NEW.profile_id AND revoked_at IS NULL) THEN
      RAISE EXCEPTION 'PERSON_IS_SELLER_USER: this person is an active seller user and cannot be staff' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.staff_not_seller_user_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_staff_not_seller_user ON public.staff;
CREATE TRIGGER trg_staff_not_seller_user
  BEFORE INSERT OR UPDATE ON public.staff
  FOR EACH ROW EXECUTE FUNCTION public.staff_not_seller_user_guard();

CREATE OR REPLACE FUNCTION public.app_role_grants_not_seller_user_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  IF NEW.revoked_at IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('role-membership:' || NEW.profile_id::text, 0));
    IF EXISTS (SELECT 1 FROM public.seller_users WHERE profile_id = NEW.profile_id AND revoked_at IS NULL) THEN
      RAISE EXCEPTION 'PERSON_IS_SELLER_USER: this person is an active seller user and cannot have an ESS role' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.app_role_grants_not_seller_user_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_app_role_grants_not_seller_user ON public.app_role_grants;
CREATE TRIGGER trg_app_role_grants_not_seller_user
  BEFORE INSERT OR UPDATE ON public.app_role_grants
  FOR EACH ROW EXECUTE FUNCTION public.app_role_grants_not_seller_user_guard();

-- ============================================================================
-- 4. The write path. Refusals are RAISE EXCEPTION with a fixed code at the start of the message:
--    P0001 SELLER_NOT_ACTIVE, SELLER_USER_LIMIT, PERSON_IS_STAFF, PERSON_HAS_ESS_ROLE, PERSON_IS_SELLER_USER, NOT_ACTIVE,
--          USE_ADD_SELLER_USER (direct insert, section 2)
--    22023 INVALID_ROLE, UNKNOWN_ACTOR, INVALID_EXPIRY
-- ============================================================================

-- Adds an OWNER or MEMBER to an ACTIVE seller (at most 3 active users). Locks: the seller row, then the person.
CREATE OR REPLACE FUNCTION public.add_seller_user(p_seller uuid, p_profile uuid, p_role text, p_actor uuid)
RETURNS public.seller_users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_status text;
  v_row    public.seller_users;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_actor) THEN
    RAISE EXCEPTION 'UNKNOWN_ACTOR: the actor is not a known profile' USING ERRCODE = '22023';
  END IF;
  IF p_role IS NULL OR p_role NOT IN ('OWNER', 'MEMBER') THEN
    RAISE EXCEPTION 'INVALID_ROLE: the role must be OWNER or MEMBER' USING ERRCODE = '22023';
  END IF;

  -- The seller first (a suspension cannot slip in between the check and the insert; two invites for one seller queue here).
  SELECT status INTO v_status FROM public.sellers WHERE id = p_seller FOR UPDATE;
  IF v_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'SELLER_NOT_ACTIVE: the seller is %', coalesce(v_status, 'missing') USING ERRCODE = 'P0001';
  END IF;
  -- Then the person (the same lock the staff and app_role_grants triggers take).
  PERFORM pg_advisory_xact_lock(hashtextextended('role-membership:' || p_profile::text, 0));

  IF EXISTS (SELECT 1 FROM public.staff WHERE profile_id = p_profile AND is_active) THEN
    RAISE EXCEPTION 'PERSON_IS_STAFF: this person is active staff' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM public.app_role_grants WHERE profile_id = p_profile AND revoked_at IS NULL) THEN
    RAISE EXCEPTION 'PERSON_HAS_ESS_ROLE: this person has an active ESS role' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM public.seller_users WHERE profile_id = p_profile AND revoked_at IS NULL) THEN
    RAISE EXCEPTION 'PERSON_IS_SELLER_USER: this person is already an active seller user' USING ERRCODE = 'P0001';
  END IF;
  IF (SELECT count(*) FROM public.seller_users WHERE seller_id = p_seller AND revoked_at IS NULL) >= 3 THEN
    RAISE EXCEPTION 'SELLER_USER_LIMIT: a seller can have at most 3 active users' USING ERRCODE = 'P0001';
  END IF;

  SET LOCAL marketplace.via_add_seller_user = 'on';
  INSERT INTO public.seller_users (seller_id, profile_id, role, granted_by)
  VALUES (p_seller, p_profile, p_role, p_actor)
  RETURNING * INTO v_row;
  SET LOCAL marketplace.via_add_seller_user = 'off';
  RETURN v_row;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.add_seller_user(uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_seller_user(uuid, uuid, text, uuid) TO service_role;

-- Ends an active membership and the person's browser sessions (an already revoked or unknown row: NOT_ACTIVE).
CREATE OR REPLACE FUNCTION public.revoke_seller_user(p_user uuid, p_actor uuid)
RETURNS public.seller_users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_row public.seller_users;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_actor) THEN
    RAISE EXCEPTION 'UNKNOWN_ACTOR: the actor is not a known profile' USING ERRCODE = '22023';
  END IF;
  UPDATE public.seller_users
     SET revoked_at = now(), revoked_by = p_actor
   WHERE id = p_user AND revoked_at IS NULL
  RETURNING * INTO v_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_ACTIVE: this seller user is not active' USING ERRCODE = 'P0001';
  END IF;
  DELETE FROM auth.sessions WHERE user_id = v_row.profile_id;
  -- The stamp is taken after the DELETE (see the header, point 3).
  UPDATE public.seller_users SET sessions_valid_after = clock_timestamp() WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.revoke_seller_user(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_seller_user(uuid, uuid) TO service_role;

-- A new first-access window for an active user: must change the password again, old sessions end.
CREATE OR REPLACE FUNCTION public.reissue_seller_access(p_user uuid, p_actor uuid, p_expires_at timestamptz)
RETURNS public.seller_users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_row public.seller_users;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_actor) THEN
    RAISE EXCEPTION 'UNKNOWN_ACTOR: the actor is not a known profile' USING ERRCODE = '22023';
  END IF;
  IF p_expires_at IS NULL THEN
    RAISE EXCEPTION 'INVALID_EXPIRY: the access expiry is required' USING ERRCODE = '22023';
  END IF;
  UPDATE public.seller_users
     SET must_change_password = true, access_expires_at = p_expires_at
   WHERE id = p_user AND revoked_at IS NULL
  RETURNING * INTO v_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_ACTIVE: this seller user is not active' USING ERRCODE = 'P0001';
  END IF;
  DELETE FROM auth.sessions WHERE user_id = v_row.profile_id;
  -- The stamp is taken after the DELETE (see the header, point 3).
  UPDATE public.seller_users SET sessions_valid_after = clock_timestamp() WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.reissue_seller_access(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reissue_seller_access(uuid, uuid, timestamptz) TO service_role;

-- Per-request check of the access token's session. Read-only. 'OK', 'NO_SESSION' (no such session for this person, or the
-- person has no active membership) or 'STALE_SESSION' (the session started before sessions_valid_after; a refresh keeps the
-- session and its created_at, so only a new sign-in gets past this).
CREATE OR REPLACE FUNCTION public.seller_session_check(p_profile uuid, p_session uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_created     timestamptz;
  v_valid_after timestamptz;
BEGIN
  SELECT s.created_at INTO v_created FROM auth.sessions s WHERE s.id = p_session AND s.user_id = p_profile;
  IF NOT FOUND THEN
    RETURN 'NO_SESSION';
  END IF;
  SELECT u.sessions_valid_after INTO v_valid_after
    FROM public.seller_users u WHERE u.profile_id = p_profile AND u.revoked_at IS NULL;
  IF NOT FOUND THEN
    RETURN 'NO_SESSION';
  END IF;
  IF v_created IS NULL OR v_created < v_valid_after THEN
    RETURN 'STALE_SESSION';
  END IF;
  RETURN 'OK';
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.seller_session_check(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.seller_session_check(uuid, uuid) TO service_role;

-- The person has set their own password: the first-access flags go.
CREATE OR REPLACE FUNCTION public.mark_seller_password_changed(p_profile uuid)
RETURNS public.seller_users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_row public.seller_users;
BEGIN
  UPDATE public.seller_users
     SET must_change_password = false, access_expires_at = NULL
   WHERE profile_id = p_profile AND revoked_at IS NULL
  RETURNING * INTO v_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_ACTIVE: this person is not an active seller user' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_row;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.mark_seller_password_changed(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_seller_password_changed(uuid) TO service_role;

-- The five functions belong to postgres whoever applies this file (the live release check also asserts it).
ALTER FUNCTION public.add_seller_user(uuid, uuid, text, uuid) OWNER TO postgres;
ALTER FUNCTION public.revoke_seller_user(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.reissue_seller_access(uuid, uuid, timestamptz) OWNER TO postgres;
ALTER FUNCTION public.seller_session_check(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.mark_seller_password_changed(uuid) OWNER TO postgres;

-- ============================================================================
-- 5. Audit columns (old rows stay NULL) and the website's new scope
-- ============================================================================
ALTER TABLE public.activity_logs ADD COLUMN IF NOT EXISTS actor_kind text
  CHECK (actor_kind IN ('PYS_STAFF', 'ESS_STAFF', 'SELLER', 'SYSTEM'));
ALTER TABLE public.activity_logs ADD COLUMN IF NOT EXISTS seller_id uuid REFERENCES public.sellers(id);

UPDATE public.integration_clients
   SET scopes = array_append(scopes, 'seller:access')
 WHERE client_code = 'ESS_WEB' AND NOT ('seller:access' = ANY (scopes));
