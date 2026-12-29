-- S14 R2.4: seller messages, change requests, and removing a customer's details from a seller's view.
-- Needs: 20261219000000_seller_listings.sql (R2.2) applied first (the guard checks it).
-- Rollback: supabase/rollback/20261220_seller_messages_rollback.sql
-- Tests:    supabase/tests/seller_messages.staging.sql (run with --prelude <this file>: inside the test's transaction, undone by
--           its ROLLBACK), server/tests/sellerMessagesMigration.test.ts (PGlite: apply, guard, run twice, rollback)
-- Safe to run twice. Additive: the running (R2.3) API server never names anything new here, so this runs on live BEFORE the new
-- API server is deployed. No BEGIN / COMMIT: the staging runner and the live paste file wrap it with the history row
-- (20261220000000 seller_messages) and set lock_timeout. It must be ONE transaction (LOCK TABLE refuses to run outside one).
--
-- 0. Locks: revisions, enquiry lines, sellers, activity log. An approval locks the revision first and then the seller, so it
--    waits here holding nothing, never a deadlock. Held until the transaction ends.
--    The new foreign keys to profiles also block writes to profiles (not reads, not foreign key checks) until then.
-- 1. Guard: stop before any change if R2.2 is missing.
-- 2. seller_notifications: one row per message to a seller. It holds kind, subject and note; the website owns the sentences.
--    source_key makes each message unique. service_role may read, insert (the late-price tick) and mark as read, nothing else.
--    entity_id: the revision, the enquiry (web_intakes) or the change request; NULL for a status message.
-- 3. seller_change_requests: what a seller OWNER asks ESS to change. One PENDING request per seller; a decided one is final.
-- 4. web_intake_items.customer_removed_at / _by: ESS removed the customer's details from the seller's view (both or none).
-- 5. activity_logs: the index for a seller's activity page.
-- 6. The triggers that write the messages, in the same transaction as the event: SECURITY DEFINER, owner postgres, empty
--    search_path, EXECUTE for nobody (a trigger needs none). They write nothing for ESS's own seller. Every text is cut with
--    left() to its column's limit, so a long name or reason can never stop an approval, a hand-over or a suspension. No customer
--    data and no status_reason is copied.
-- 7. apply_seller_change_request: writes the seller's new details and marks the request APPLIED, together or not at all.

-- ============================================================================
-- 0. Locks
-- ============================================================================
-- EXCLUSIVE: blocks every write and SELECT ... FOR UPDATE on the revisions; plain reads go on.
LOCK TABLE public.ess_product_revisions IN EXCLUSIVE MODE;
-- ACCESS EXCLUSIVE: what ADD COLUMN takes anyway.
LOCK TABLE public.web_intake_items IN ACCESS EXCLUSIVE MODE;
-- SHARE ROW EXCLUSIVE: what CREATE TRIGGER and a new foreign key take; another table's foreign key check does not wait.
LOCK TABLE public.sellers IN SHARE ROW EXCLUSIVE MODE;
-- SHARE: what CREATE INDEX takes; blocks writes, not reads.
LOCK TABLE public.activity_logs IN SHARE MODE;

-- ============================================================================
-- 1. Guard (before anything changes)
-- ============================================================================
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'ess_products' AND column_name = 'taken_down_by_kind') THEN
    RAISE EXCEPTION 'SELLER_MESSAGES_GUARD: 20261219000000_seller_listings.sql is not applied. Apply it first.';
  END IF;
END $guard$;

-- ============================================================================
-- 2. Messages
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.seller_notifications (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id   uuid NOT NULL REFERENCES public.sellers(id),
  kind        text NOT NULL CHECK (kind IN ('LISTING_APPROVED', 'LISTING_REJECTED', 'ENQUIRY_ASSIGNED', 'ENQUIRY_OVERDUE',
                                            'SELLER_SUSPENDED', 'SELLER_REACTIVATED', 'CHANGE_REQUEST_DECIDED')),
  entity_id   uuid,
  subject     text CHECK (subject IS NULL OR length(subject) <= 200),
  note        text CHECK (note IS NULL OR length(note) <= 500),
  source_key  text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  read_at     timestamptz,
  read_by     uuid REFERENCES public.profiles(id)
);
CREATE INDEX IF NOT EXISTS idx_seller_notifications_seller
  ON public.seller_notifications (seller_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_seller_notifications_unread
  ON public.seller_notifications (seller_id) WHERE read_at IS NULL;

ALTER TABLE public.seller_notifications ENABLE ROW LEVEL SECURITY;  -- no policy on purpose: only service_role (which skips RLS) uses it
REVOKE ALL ON TABLE public.seller_notifications FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE (read_at, read_by) ON TABLE public.seller_notifications TO service_role;

-- ============================================================================
-- 3. Change requests
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.seller_change_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id     uuid NOT NULL REFERENCES public.sellers(id),
  requested_by  uuid NOT NULL REFERENCES public.profiles(id),
  payload       jsonb NOT NULL,   -- the requested values
  base          jsonb NOT NULL,   -- the same fields as they were when the request was sent
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPLIED', 'REJECTED')),
  reviewed_by   uuid REFERENCES public.profiles(id),
  reviewed_at   timestamptz,
  reason        text CHECK (reason IS NULL OR length(reason) <= 500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT seller_change_requests_decided_check
    CHECK ((status <> 'PENDING') = (reviewed_by IS NOT NULL) AND (status <> 'PENDING') = (reviewed_at IS NOT NULL)),
  CONSTRAINT seller_change_requests_rejected_reason_check
    CHECK (status <> 'REJECTED' OR (reason IS NOT NULL AND btrim(reason) <> ''))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_seller_change_requests_one_pending
  ON public.seller_change_requests (seller_id) WHERE status = 'PENDING';

ALTER TABLE public.seller_change_requests ENABLE ROW LEVEL SECURITY;  -- no policy on purpose, as above
REVOKE ALL ON TABLE public.seller_change_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE (status, reviewed_by, reviewed_at, reason) ON TABLE public.seller_change_requests TO service_role;

-- A decided request cannot be changed, whoever runs it (the table owner included).
CREATE OR REPLACE FUNCTION public.seller_change_requests_decided_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  IF OLD.status <> 'PENDING' THEN
    RAISE EXCEPTION 'seller_change_requests: a decided request (%) cannot be changed', OLD.status USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.seller_change_requests_decided_immutable() FROM PUBLIC, anon, authenticated, service_role;
ALTER FUNCTION public.seller_change_requests_decided_immutable() OWNER TO postgres;

DROP TRIGGER IF EXISTS trg_seller_change_requests_decided_immutable ON public.seller_change_requests;
CREATE TRIGGER trg_seller_change_requests_decided_immutable
  BEFORE UPDATE ON public.seller_change_requests
  FOR EACH ROW EXECUTE FUNCTION public.seller_change_requests_decided_immutable();

-- ============================================================================
-- 4. Customer details removed from the seller's view
-- ============================================================================
ALTER TABLE public.web_intake_items ADD COLUMN IF NOT EXISTS customer_removed_at timestamptz;
ALTER TABLE public.web_intake_items ADD COLUMN IF NOT EXISTS customer_removed_by uuid REFERENCES public.profiles(id);
ALTER TABLE public.web_intake_items DROP CONSTRAINT IF EXISTS web_intake_items_customer_removed_pair_check;
ALTER TABLE public.web_intake_items ADD CONSTRAINT web_intake_items_customer_removed_pair_check
  CHECK ((customer_removed_at IS NULL) = (customer_removed_by IS NULL));

-- ============================================================================
-- 5. A seller's activity page
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_activity_logs_seller
  ON public.activity_logs (seller_id, created_at DESC, id DESC) WHERE seller_id IS NOT NULL;

-- ============================================================================
-- 6. The triggers that write the messages
-- ============================================================================
-- 6a. A listing was approved or rejected. Subject: the name in the revision, else the live product's name (only
-- while the product is still this seller's), else the product id.
CREATE OR REPLACE FUNCTION public.notify_seller_listing()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  INSERT INTO public.seller_notifications (seller_id, kind, entity_id, subject, note, source_key)
  SELECT s.id, 'LISTING_' || NEW.status, NEW.id,
         left(coalesce(nullif(btrim(NEW.payload ->> 'name'), ''),
                       (SELECT nullif(btrim(p.name), '') FROM public.ess_products p
                         WHERE p.id = NEW.product_id AND p.seller_id = NEW.seller_id),
                       NEW.product_id), 200),
         CASE WHEN NEW.status = 'REJECTED' THEN left(NEW.review_reason, 500) END,
         'listing:' || NEW.id
    FROM public.sellers s
   WHERE s.id = NEW.seller_id AND NOT s.is_first_party
  ON CONFLICT (source_key) DO NOTHING;
  RETURN NULL;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.notify_seller_listing() FROM PUBLIC, anon, authenticated, service_role;
ALTER FUNCTION public.notify_seller_listing() OWNER TO postgres;

DROP TRIGGER IF EXISTS trg_revisions_notify_seller ON public.ess_product_revisions;
CREATE TRIGGER trg_revisions_notify_seller
  AFTER UPDATE OF status ON public.ess_product_revisions
  FOR EACH ROW WHEN (NEW.status IN ('APPROVED', 'REJECTED') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.notify_seller_listing();

-- 6b. An enquiry line was handed over. One message per enquiry and seller (the key), however many lines. Only the enquiry number.
CREATE OR REPLACE FUNCTION public.notify_seller_enquiry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  INSERT INTO public.seller_notifications (seller_id, kind, entity_id, subject, source_key)
  SELECT s.id, 'ENQUIRY_ASSIGNED', w.id, left(w.intake_number, 200), 'enquiry:' || w.id || ':' || s.id
    FROM public.sellers s, public.web_intakes w
   WHERE s.id = NEW.seller_id AND NOT s.is_first_party AND w.id = NEW.intake_id
  ON CONFLICT (source_key) DO NOTHING;
  RETURN NULL;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.notify_seller_enquiry() FROM PUBLIC, anon, authenticated, service_role;
ALTER FUNCTION public.notify_seller_enquiry() OWNER TO postgres;

DROP TRIGGER IF EXISTS trg_web_intake_items_notify_seller ON public.web_intake_items;
CREATE TRIGGER trg_web_intake_items_notify_seller
  AFTER UPDATE OF seller_notified_at ON public.web_intake_items
  FOR EACH ROW WHEN (OLD.seller_notified_at IS NULL AND NEW.seller_notified_at IS NOT NULL)
  EXECUTE FUNCTION public.notify_seller_enquiry();

-- 6c. A seller was suspended or reactivated. The status_reason is internal and is not copied. The random part of the key: the
-- same change can happen again later, and the trigger runs once per change.
CREATE OR REPLACE FUNCTION public.notify_seller_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  INSERT INTO public.seller_notifications (seller_id, kind, source_key)
  VALUES (NEW.id, CASE NEW.status WHEN 'SUSPENDED' THEN 'SELLER_SUSPENDED' ELSE 'SELLER_REACTIVATED' END,
          'status:' || NEW.id || ':' || gen_random_uuid())
  ON CONFLICT (source_key) DO NOTHING;
  RETURN NULL;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.notify_seller_status() FROM PUBLIC, anon, authenticated, service_role;
ALTER FUNCTION public.notify_seller_status() OWNER TO postgres;

DROP TRIGGER IF EXISTS trg_sellers_notify_status ON public.sellers;
CREATE TRIGGER trg_sellers_notify_status
  AFTER UPDATE OF status ON public.sellers
  FOR EACH ROW WHEN (NOT NEW.is_first_party
                     AND ((OLD.status = 'ACTIVE' AND NEW.status = 'SUSPENDED') OR (OLD.status = 'SUSPENDED' AND NEW.status = 'ACTIVE')))
  EXECUTE FUNCTION public.notify_seller_status();

-- 6d. A change request was applied or rejected.
CREATE OR REPLACE FUNCTION public.notify_seller_change_request()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  INSERT INTO public.seller_notifications (seller_id, kind, entity_id, subject, note, source_key)
  SELECT s.id, 'CHANGE_REQUEST_DECIDED', NEW.id, NEW.status, left(NEW.reason, 500), 'change:' || NEW.id
    FROM public.sellers s
   WHERE s.id = NEW.seller_id AND NOT s.is_first_party
  ON CONFLICT (source_key) DO NOTHING;
  RETURN NULL;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.notify_seller_change_request() FROM PUBLIC, anon, authenticated, service_role;
ALTER FUNCTION public.notify_seller_change_request() OWNER TO postgres;

DROP TRIGGER IF EXISTS trg_seller_change_requests_notify ON public.seller_change_requests;
CREATE TRIGGER trg_seller_change_requests_notify
  AFTER UPDATE OF status ON public.seller_change_requests
  FOR EACH ROW WHEN (NEW.status IN ('APPLIED', 'REJECTED') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.notify_seller_change_request();

-- ============================================================================
-- 7. Apply a change request
-- ============================================================================
-- Called by the API server (service_role) only. The API works out p_updates (keys = sellers column names) from the seller it
-- read, and passes that row's updated_at. A key left out keeps its value; a JSON null clears it. {} only marks the request
-- APPLIED. Locks: the request, then the seller. Refusals: SQLSTATE P0001 and a message that starts with a fixed code:
--   REQUEST_NOT_FOUND  no request with this id
--   NOT_PENDING        the request was already decided
--   SELLER_CHANGED     the seller's updated_at is not exactly p_seller_updated_at (it changed since it was read)
--   INVALID_PAYLOAD    no actor, p_updates is not an object, or it has a key that is not in c_keys
-- A value the table refuses (e.g. legal_name null) raises the table's own error. Any error undoes everything the call did.
-- sellers has no trigger that moves updated_at, so it is set here: a save that still holds the old value then matches no row.
CREATE OR REPLACE FUNCTION public.apply_seller_change_request(p_request uuid, p_actor uuid, p_seller_updated_at timestamptz, p_updates jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  c_keys CONSTANT text[] := ARRAY[
    'legal_name', 'trade_name', 'gstin', 'address', 'phone', 'email', 'grievance_officer_name', 'grievance_officer_email',
    'grievance_officer_phone', 'return_policy', 'verification', 'verified_at', 'verified_by', 'reverify_due_on'];
  v_status     text;
  v_seller     uuid;
  v_updated_at timestamptz;
  v_bad        text;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: actor required' USING ERRCODE = 'P0001';
  END IF;
  IF jsonb_typeof(p_updates) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: the updates must be a JSON object' USING ERRCODE = 'P0001';
  END IF;
  SELECT string_agg(k, ', ' ORDER BY k) INTO v_bad FROM jsonb_object_keys(p_updates) k WHERE k <> ALL (c_keys);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: not a field a change request can set: %', v_bad USING ERRCODE = 'P0001';
  END IF;

  -- The request first: a second call waits here and then sees it decided.
  SELECT status, seller_id INTO v_status, v_seller FROM public.seller_change_requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REQUEST_NOT_FOUND: change request % does not exist', p_request USING ERRCODE = 'P0001';
  END IF;
  IF v_status <> 'PENDING' THEN
    RAISE EXCEPTION 'NOT_PENDING: change request % is %', p_request, v_status USING ERRCODE = 'P0001';
  END IF;
  SELECT updated_at INTO v_updated_at FROM public.sellers WHERE id = v_seller FOR NO KEY UPDATE;
  IF v_updated_at IS DISTINCT FROM p_seller_updated_at THEN
    RAISE EXCEPTION 'SELLER_CHANGED: the seller has changed since it was read' USING ERRCODE = 'P0001';
  END IF;

  IF p_updates <> '{}'::jsonb THEN
    UPDATE public.sellers SET
      legal_name              = CASE WHEN p_updates ? 'legal_name'              THEN p_updates ->> 'legal_name'              ELSE legal_name END,
      trade_name              = CASE WHEN p_updates ? 'trade_name'              THEN p_updates ->> 'trade_name'              ELSE trade_name END,
      gstin                   = CASE WHEN p_updates ? 'gstin'                   THEN p_updates ->> 'gstin'                   ELSE gstin END,
      address                 = CASE WHEN p_updates ? 'address'                 THEN p_updates ->> 'address'                 ELSE address END,
      phone                   = CASE WHEN p_updates ? 'phone'                   THEN p_updates ->> 'phone'                   ELSE phone END,
      email                   = CASE WHEN p_updates ? 'email'                   THEN p_updates ->> 'email'                   ELSE email END,
      grievance_officer_name  = CASE WHEN p_updates ? 'grievance_officer_name'  THEN p_updates ->> 'grievance_officer_name'  ELSE grievance_officer_name END,
      grievance_officer_email = CASE WHEN p_updates ? 'grievance_officer_email' THEN p_updates ->> 'grievance_officer_email' ELSE grievance_officer_email END,
      grievance_officer_phone = CASE WHEN p_updates ? 'grievance_officer_phone' THEN p_updates ->> 'grievance_officer_phone' ELSE grievance_officer_phone END,
      return_policy           = CASE WHEN p_updates ? 'return_policy'           THEN p_updates ->> 'return_policy'           ELSE return_policy END,
      -- A JSON null must become SQL NULL: the API reads "verification is null" as "not verified".
      verification            = CASE WHEN p_updates ? 'verification'            THEN NULLIF(p_updates -> 'verification', 'null'::jsonb) ELSE verification END,
      verified_at             = CASE WHEN p_updates ? 'verified_at'             THEN (p_updates ->> 'verified_at')::timestamptz ELSE verified_at END,
      verified_by             = CASE WHEN p_updates ? 'verified_by'             THEN (p_updates ->> 'verified_by')::uuid     ELSE verified_by END,
      reverify_due_on         = CASE WHEN p_updates ? 'reverify_due_on'         THEN (p_updates ->> 'reverify_due_on')::date ELSE reverify_due_on END,
      updated_at              = clock_timestamp()
    WHERE id = v_seller;
  END IF;

  UPDATE public.seller_change_requests
     SET status = 'APPLIED', reviewed_by = p_actor, reviewed_at = now()
   WHERE id = p_request;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.apply_seller_change_request(uuid, uuid, timestamptz, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_seller_change_request(uuid, uuid, timestamptz, jsonb) TO service_role;
ALTER FUNCTION public.apply_seller_change_request(uuid, uuid, timestamptz, jsonb) OWNER TO postgres;
