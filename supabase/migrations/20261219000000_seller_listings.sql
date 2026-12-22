-- S14 R2.2: seller listings. Who took a product down (ess_products.taken_down_by_kind), and ESS's own seller can never have
-- seller users (add_seller_user refuses it).
-- Needs: 20261218000000_seller_users.sql (R2.1) applied first.
-- Rollback: supabase/rollback/20261219_seller_listings_rollback.sql
-- Tests:    supabase/tests/seller_listings.staging.sql (run with --prelude <this file>: inside the test's transaction, undone by
--           its ROLLBACK), server/tests/sellerListingsMigration.test.ts (PGlite: apply, guard, run twice, rollback)
-- Safe to run twice. Additive: the column is optional and the running (R2.1) API server never names it, so this runs on live
-- BEFORE the new API server is deployed. No BEGIN / COMMIT: the staging runner and the live paste file wrap it with the
-- history row (20261219000000 seller_listings). It must be ONE transaction (LOCK TABLE refuses to run outside one).
--
-- 0. Locks: revisions, then products, then (in the guard) the seller: the order approve_ess_product_revision takes them, so
--    an approval running at the same moment waits or is waited for, never a deadlock. Held until the transaction ends.
-- 1. Guard: stop before any change if an active seller user belongs to the first-party seller (R2.1 allowed it, because that
--    seller is always ACTIVE). Nothing is silently left active: resolve it (revoke the membership), then run this again.
-- 2. ess_products.taken_down_by_kind: 'STAFF' or 'SELLER' while a product is taken down, NULL otherwise. The API sets it on a
--    take-down and clears it on a put-back; a seller cannot put back a product that ESS took down.
--    Products already hidden today get 'STAFF', the safe default: only ESS can show them again. Only NULLs are filled, so a
--    second run keeps every value. The UPDATE queues one website refresh (the statement trigger on ess_products).
--    It also moves updated_at on those products (trg_ess_products_default_seller sets it to now()), and approval refuses a
--    CHANGE whose base_updated_at is not the product's updated_at (LIVE_CHANGED). So the base of every open change draft that
--    still matches is moved first, as the API does after a stock change (writeNow). A draft that was already stale stays stale.
--    Someone reviewing such a draft at that moment is asked to reload it (STALE_REVISION).
-- 3. add_seller_user: the R2.1 function, plus one check after the seller row lock:
--    P0001 SELLER_IS_FIRST_PARTY. Same signature, SECURITY DEFINER, empty search_path, owner postgres, EXECUTE for
--    service_role only.

-- ============================================================================
-- 0. Locks, in the order of approve_ess_product_revision
-- ============================================================================
-- EXCLUSIVE: blocks every write and SELECT ... FOR UPDATE on the revisions (an approval holds nothing while it waits here);
-- plain reads go on. ACCESS EXCLUSIVE: what ADD COLUMN takes anyway. No product or draft can change until the end.
LOCK TABLE public.ess_product_revisions IN EXCLUSIVE MODE;
LOCK TABLE public.ess_products IN ACCESS EXCLUSIVE MODE;

-- ============================================================================
-- 1. Guard (before anything changes)
-- ============================================================================
DO $guard$
BEGIN
  PERFORM 1 FROM public.sellers WHERE is_first_party FOR NO KEY UPDATE;  -- add_seller_user locks the seller row first, so no invite slips in (NO KEY: a website enquiry's foreign key check does not wait)
  IF EXISTS (SELECT 1
               FROM public.seller_users u
               JOIN public.sellers s ON s.id = u.seller_id
              WHERE u.revoked_at IS NULL AND s.is_first_party) THEN
    RAISE EXCEPTION 'SELLER_LISTINGS_GUARD: an active seller user belongs to the first-party seller. Resolve it first.';
  END IF;
END $guard$;

-- ============================================================================
-- 2. Who took a product down, and the backfill
-- ============================================================================
ALTER TABLE public.ess_products ADD COLUMN IF NOT EXISTS taken_down_by_kind text NULL CHECK (taken_down_by_kind IN ('STAFF','SELLER'));

-- Only the products the next statement changes. now() is the value the trigger gives them: it is the same in one transaction.
UPDATE public.ess_product_revisions r
   SET base_updated_at = now()
  FROM public.ess_products p
 WHERE p.id = r.product_id
   AND p.is_published = false AND p.taken_down_by_kind IS NULL
   AND r.kind = 'CHANGE' AND r.status IN ('DRAFT', 'SUBMITTED')
   AND r.base_updated_at = p.updated_at;

UPDATE public.ess_products
   SET taken_down_by_kind = 'STAFF'
 WHERE is_published = false AND taken_down_by_kind IS NULL;

-- ============================================================================
-- 3. add_seller_user refuses the first-party seller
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
  -- S14 R2.2: ESS's own seller never has seller users (the PYS invite and requireSellerUser refuse it too).
  IF EXISTS (SELECT 1 FROM public.sellers WHERE id = p_seller AND is_first_party) THEN
    RAISE EXCEPTION 'SELLER_IS_FIRST_PARTY: ESS''s own seller cannot have seller users' USING ERRCODE = 'P0001';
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
