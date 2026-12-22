-- Undo 20261219000000_seller_listings.sql (S14 R2.2): restores the R2.1 add_seller_user (verbatim, from
-- 20261218000000_seller_users.sql), drops ess_products.taken_down_by_kind, and deletes the history row.
--
-- Loses who took each product down (the moderation actor kind); whether it is hidden is kept. Run only after reverting
-- ESS-web and PYS.
--
-- The R2.1 code never names the column, so it runs correctly without it. ess_products.is_published is not touched.
-- No data-loss refusal: the only thing lost is the actor kind above (stated in the release notes).
-- Idempotent: a second run replaces the function with the same text, finds no column and no history row, and changes nothing.
-- lock_timeout (10s, this transaction only) bounds the wait for the ess_products lock that DROP COLUMN takes: if it cannot be
-- had in time, the whole transaction is rolled back and nothing changes. Run it again when the database is quieter.
-- Tests: server/tests/sellerListingsMigration.test.ts (PGlite: the R2.1 shape is back; a second run is harmless).

BEGIN;

SET LOCAL lock_timeout = '10s';

-- 1. The R2.1 add_seller_user (no first-party check). Same signature, so CREATE OR REPLACE keeps its grants; they are restated.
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
ALTER FUNCTION public.add_seller_user(uuid, uuid, text, uuid) OWNER TO postgres;

-- 2. The column (its check goes with it).
ALTER TABLE public.ess_products DROP COLUMN IF EXISTS taken_down_by_kind;

-- 3. Forget the migration in the history, so it counts as not applied.
DO $$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    EXECUTE $q$DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261219000000'$q$;
  END IF;
  IF to_regclass('public._staging_applied_migrations') IS NOT NULL THEN
    EXECUTE $q$DELETE FROM public._staging_applied_migrations WHERE name = '20261219000000_seller_listings.sql'$q$;
  END IF;
END $$;

COMMIT;
