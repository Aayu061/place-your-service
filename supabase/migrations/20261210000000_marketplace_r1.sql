-- S14 R1 marketplace database changes (PR 1). Sections are appended task by task; every section is safe to run twice.
-- Rollback: supabase/rollback/20261210_marketplace_r1_rollback.sql (undoes the sections in reverse order).
-- Tests:    supabase/tests/marketplace_r1.staging.sql
-- New tables: RLS on, no policies, REVOKE ALL from anon and authenticated. New functions: SECURITY INVOKER, empty search_path (every table name is schema-qualified), EXECUTE for service_role only.

-- ============================================================================
-- 1. Seller verification columns, enquiry hand-over columns, the website's per-form id, the seller guard
-- ============================================================================

-- 1a. Sellers: verification record and the request a seller was created from (one seller per request).
ALTER TABLE public.sellers ADD COLUMN IF NOT EXISTS agreement_accepted_on date;
ALTER TABLE public.sellers ADD COLUMN IF NOT EXISTS verified_at timestamptz;
ALTER TABLE public.sellers ADD COLUMN IF NOT EXISTS verified_by uuid REFERENCES public.profiles(id);
ALTER TABLE public.sellers ADD COLUMN IF NOT EXISTS verification jsonb;
ALTER TABLE public.sellers ADD COLUMN IF NOT EXISTS reverify_due_on date;
ALTER TABLE public.sellers ADD COLUMN IF NOT EXISTS status_reason text
  CHECK (status_reason IS NULL OR length(status_reason) <= 500);
ALTER TABLE public.sellers ADD COLUMN IF NOT EXISTS created_from_intake_id uuid UNIQUE REFERENCES public.web_intakes(id);

-- 1b. Enquiry lines: seller hand-over and how a line was closed.
ALTER TABLE public.web_intake_items ADD COLUMN IF NOT EXISTS seller_notified_at timestamptz;
ALTER TABLE public.web_intake_items ADD COLUMN IF NOT EXISTS seller_notified_by uuid REFERENCES public.profiles(id);
ALTER TABLE public.web_intake_items ADD COLUMN IF NOT EXISTS quoted_via text
  CHECK (quoted_via IN ('STAFF', 'SELLER'));
ALTER TABLE public.web_intake_items ADD COLUMN IF NOT EXISTS close_reason text
  CHECK (close_reason IN ('SELLER_NO_RESPONSE', 'CUSTOMER_NOT_INTERESTED', 'OTHER'));
ALTER TABLE public.web_intake_items ADD COLUMN IF NOT EXISTS close_note text
  CHECK (close_note IS NULL OR length(close_note) <= 500);

-- 1c. Enquiries: the website's per-form id, so a double submit creates one enquiry.
-- client_request_id is a uuid column, so anything that is not a genuine UUID is refused by the type itself.
ALTER TABLE public.web_intakes ADD COLUMN IF NOT EXISTS client_request_id uuid;
ALTER TABLE public.web_intakes ADD COLUMN IF NOT EXISTS request_fingerprint text
  CHECK (request_fingerprint ~ '^[0-9a-f]{64}$');
ALTER TABLE public.web_intakes DROP CONSTRAINT IF EXISTS web_intakes_client_request_pair_check;
ALTER TABLE public.web_intakes ADD CONSTRAINT web_intakes_client_request_pair_check
  CHECK ((client_request_id IS NULL) = (request_fingerprint IS NULL));
CREATE UNIQUE INDEX IF NOT EXISTS uq_web_intakes_client_request
  ON public.web_intakes (client_request_id) WHERE client_request_id IS NOT NULL;

-- 1d. Seller guard: no seller is ever deleted, seller_code and is_first_party never change, the first-party seller (ESS) stays ACTIVE.
-- Every other update is allowed.
CREATE OR REPLACE FUNCTION public.sellers_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'sellers_guard: a seller cannot be deleted (use status instead)' USING ERRCODE = '23514';
  END IF;
  IF NEW.seller_code IS DISTINCT FROM OLD.seller_code THEN
    RAISE EXCEPTION 'sellers_guard: seller_code cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW.is_first_party IS DISTINCT FROM OLD.is_first_party THEN
    RAISE EXCEPTION 'sellers_guard: is_first_party cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF OLD.is_first_party AND NEW.status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'sellers_guard: the first-party seller must stay ACTIVE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_sellers_guard ON public.sellers;
CREATE TRIGGER trg_sellers_guard BEFORE UPDATE OR DELETE ON public.sellers
  FOR EACH ROW EXECUTE FUNCTION public.sellers_guard();

REVOKE EXECUTE ON FUNCTION public.sellers_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sellers_guard() TO service_role;
-- sellers, web_intake_items and web_intakes already have RLS on and no access for anon / authenticated (20261118040000, 20261119010000).

-- ============================================================================
-- 2. Listing revisions: one row per proposed new product or change, with a history that can never be edited
-- ============================================================================

-- product_id has no foreign key on purpose: it is the id the product has or will get, and the history must survive
-- the product being deleted. The partial unique index allows one open (DRAFT or SUBMITTED) revision per product.
CREATE TABLE IF NOT EXISTS public.ess_product_revisions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id       text NOT NULL,
  seller_id        uuid NOT NULL REFERENCES public.sellers(id),
  kind             text NOT NULL CHECK (kind IN ('NEW', 'CHANGE')),
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'WITHDRAWN')),
  base_updated_at  timestamptz,
  before           jsonb,
  author_kind      text NOT NULL DEFAULT 'STAFF' CHECK (author_kind IN ('STAFF', 'SELLER')),
  created_by       uuid NOT NULL REFERENCES public.profiles(id),
  submitted_at     timestamptz,
  submitted_by     uuid REFERENCES public.profiles(id),
  reviewed_at      timestamptz,
  reviewed_by      uuid REFERENCES public.profiles(id),
  review_reason    text CHECK (review_reason IS NULL OR length(review_reason) <= 500),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_revisions_one_open
  ON public.ess_product_revisions (product_id) WHERE status IN ('DRAFT', 'SUBMITTED');
CREATE INDEX IF NOT EXISTS idx_revisions_seller_status
  ON public.ess_product_revisions (seller_id, status);

-- 2a. A finished revision (APPROVED, REJECTED, WITHDRAWN) cannot be updated, reopened or deleted, and the table cannot be
-- truncated. It is a trigger, so it applies to every role, including service_role and the table owner.
CREATE OR REPLACE FUNCTION public.ess_product_revisions_finished_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'ess_product_revisions: the revision history cannot be truncated' USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('APPROVED', 'REJECTED', 'WITHDRAWN') THEN
    RAISE EXCEPTION 'ess_product_revisions: a % revision cannot be changed or deleted', OLD.status USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.ess_product_revisions_touch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  -- clock_timestamp(), not now(): every update gets a new value, even two updates in one transaction. The approve and
  -- reject functions compare updated_at exactly with the value the reviewer loaded (STALE_REVISION).
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_revisions_finished_immutable ON public.ess_product_revisions;
CREATE TRIGGER trg_revisions_finished_immutable BEFORE UPDATE OR DELETE ON public.ess_product_revisions
  FOR EACH ROW EXECUTE FUNCTION public.ess_product_revisions_finished_immutable();
DROP TRIGGER IF EXISTS trg_revisions_no_truncate ON public.ess_product_revisions;
CREATE TRIGGER trg_revisions_no_truncate BEFORE TRUNCATE ON public.ess_product_revisions
  FOR EACH STATEMENT EXECUTE FUNCTION public.ess_product_revisions_finished_immutable();
DROP TRIGGER IF EXISTS trg_revisions_touch ON public.ess_product_revisions;
CREATE TRIGGER trg_revisions_touch BEFORE UPDATE ON public.ess_product_revisions
  FOR EACH ROW EXECUTE FUNCTION public.ess_product_revisions_touch();

-- 2b. Access: the API server (service_role) only. RLS on, no policy, nothing for anon / authenticated / PUBLIC.
ALTER TABLE public.ess_product_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ess_product_revisions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.ess_product_revisions TO service_role;
REVOKE EXECUTE ON FUNCTION public.ess_product_revisions_finished_immutable() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ess_product_revisions_finished_immutable() TO service_role;
REVOKE EXECUTE ON FUNCTION public.ess_product_revisions_touch() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ess_product_revisions_touch() TO service_role;

-- ============================================================================
-- 3. Approve or reject a revision: the only way a listing revision reaches ess_products, in one transaction
-- ============================================================================
-- Called by the API server (service_role) only. Refusals are RAISE EXCEPTION with SQLSTATE P0001 and a message that starts
-- with a fixed code and a colon, for the server to map:
--   REVISION_NOT_FOUND  no revision with this id
--   NOT_SUBMITTED       the revision is not SUBMITTED (e.g. already approved, rejected, withdrawn, or still a draft)
--   STALE_REVISION      the revision's updated_at is not exactly p_expected_updated_at (it changed since the reviewer loaded it)
--   INVALID_PAYLOAD     no actor (p_actor is NULL), payload is not an object, is empty, breaks the price rules (see below), has a key that is not one of the 21 listing fields, or NEW has no name
--   SELLER_NOT_ACTIVE   the revision's seller is not ACTIVE
--   PRODUCT_EXISTS      NEW, and a product with this id already exists
--   PRODUCT_MISSING     CHANGE, and the product no longer exists
--   SELLER_MISMATCH     CHANGE, and the live product belongs to another seller
--   LIVE_CHANGED        CHANGE, and the live product's updated_at is not the revision's base_updated_at
--   REASON_REQUIRED     reject without a reason
-- A value the table refuses (e.g. a negative mrp, text where a number is needed) raises the table's own error. Any error undoes
-- everything the call did. The trigger trg_ess_products_revalidate queues the website refresh (one per transaction).
-- No dynamic SQL: payload keys are checked against a fixed list and every column is written by an explicit CASE.

CREATE OR REPLACE FUNCTION public.approve_ess_product_revision(p_revision uuid, p_actor uuid, p_expected_updated_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $function$
DECLARE
  -- The 21 listing fields: payload key -> ess_products column (as PRODUCT_COLUMNS in server/src/services/essAdmin.service.ts;
  -- stock, isPublished and displayOrder are not listing fields).
  c_fields CONSTANT jsonb := '{
    "name": "name", "category": "category", "brand": "brand", "modelNumber": "model_number", "tonnage": "tonnage",
    "starRating": "star_rating", "price": "price", "mrp": "mrp", "isCustomQuote": "is_custom_quote", "description": "description",
    "coolingCapacity": "cooling_capacity", "powerConsumption": "power_consumption", "refrigerant": "refrigerant",
    "noiseLevel": "noise_level", "dimensions": "dimensions", "keyFeatures": "key_features", "imageUrl": "image_url",
    "warranty": "warranty", "countryOfOrigin": "country_of_origin", "spaceType": "space_type", "idealFor": "ideal_for"}';
  v_rev    public.ess_product_revisions%ROWTYPE;
  v_live   public.ess_products%ROWTYPE;
  v_p      jsonb;
  v_bad    text;
  v_seller text;
  v_before jsonb := '{}'::jsonb;
  v_cname  text;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: actor required' USING ERRCODE = 'P0001';
  END IF;
  -- Lock the revision first, then (CHANGE) the live product, then check. A second approval waits here and then sees APPROVED.
  SELECT * INTO v_rev FROM public.ess_product_revisions WHERE id = p_revision FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REVISION_NOT_FOUND: revision % does not exist', p_revision USING ERRCODE = 'P0001';
  END IF;
  IF v_rev.kind = 'CHANGE' THEN
    SELECT * INTO v_live FROM public.ess_products WHERE id = v_rev.product_id FOR UPDATE;
  END IF;

  IF v_rev.status <> 'SUBMITTED' THEN
    RAISE EXCEPTION 'NOT_SUBMITTED: revision % is %', p_revision, v_rev.status USING ERRCODE = 'P0001';
  END IF;
  IF v_rev.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'STALE_REVISION: revision % has changed since it was loaded', p_revision USING ERRCODE = 'P0001';
  END IF;

  v_p := v_rev.payload;
  IF jsonb_typeof(v_p) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: the payload must be a JSON object' USING ERRCODE = 'P0001';
  END IF;
  SELECT string_agg(k, ', ' ORDER BY k) INTO v_bad FROM jsonb_object_keys(v_p) k WHERE NOT c_fields ? k;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: not a listing field: %', v_bad USING ERRCODE = 'P0001';
  END IF;
  IF v_p = '{}'::jsonb THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: the payload is empty' USING ERRCODE = 'P0001';
  END IF;
  IF v_rev.kind = 'NEW' AND NOT v_p ? 'name' THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: a new listing needs a name' USING ERRCODE = 'P0001';
  END IF;

  -- FOR SHARE: the seller cannot be suspended while this approval is being written.
  SELECT status INTO v_seller FROM public.sellers WHERE id = v_rev.seller_id FOR SHARE;
  IF v_seller IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'SELLER_NOT_ACTIVE: the seller is %', coalesce(v_seller, 'missing') USING ERRCODE = 'P0001';
  END IF;

  IF v_rev.kind = 'NEW' THEN
    IF EXISTS (SELECT 1 FROM public.ess_products WHERE id = v_rev.product_id) THEN
      RAISE EXCEPTION 'PRODUCT_EXISTS: product % already exists', v_rev.product_id USING ERRCODE = 'P0001';
    END IF;
    -- Create the row (column defaults for every field the payload leaves out), then fill it below like a CHANGE.
    BEGIN
      INSERT INTO public.ess_products (id, name, seller_id, is_published, stock, in_stock)
      VALUES (v_rev.product_id, v_p ->> 'name', v_rev.seller_id, true, 0, false);
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
      IF v_cname = 'ess_products_pkey' THEN
        RAISE EXCEPTION 'PRODUCT_EXISTS: product % already exists', v_rev.product_id USING ERRCODE = 'P0001';
      END IF;
      RAISE;
    END;
  ELSE
    IF v_live.id IS NULL THEN
      RAISE EXCEPTION 'PRODUCT_MISSING: product % does not exist', v_rev.product_id USING ERRCODE = 'P0001';
    END IF;
    IF v_live.seller_id IS DISTINCT FROM v_rev.seller_id THEN
      RAISE EXCEPTION 'SELLER_MISMATCH: product % belongs to another seller', v_rev.product_id USING ERRCODE = 'P0001';
    END IF;
    IF v_live.updated_at IS DISTINCT FROM v_rev.base_updated_at THEN
      RAISE EXCEPTION 'LIVE_CHANGED: product % changed after the revision was drafted', v_rev.product_id USING ERRCODE = 'P0001';
    END IF;
    -- The live values of exactly the payload keys, in the payload's shape (camelCase keys), so the change can be shown as a diff.
    SELECT jsonb_object_agg(k, to_jsonb(v_live) -> (c_fields ->> k)) INTO v_before FROM jsonb_object_keys(v_p) k;
  END IF;

  UPDATE public.ess_products SET
    name              = CASE WHEN v_p ? 'name'             THEN v_p ->> 'name'                     ELSE name END,
    category          = CASE WHEN v_p ? 'category'         THEN v_p ->> 'category'                 ELSE category END,
    brand             = CASE WHEN v_p ? 'brand'            THEN v_p ->> 'brand'                    ELSE brand END,
    model_number      = CASE WHEN v_p ? 'modelNumber'      THEN v_p ->> 'modelNumber'              ELSE model_number END,
    tonnage           = CASE WHEN v_p ? 'tonnage'          THEN v_p ->> 'tonnage'                  ELSE tonnage END,
    star_rating       = CASE WHEN v_p ? 'starRating'       THEN v_p ->> 'starRating'               ELSE star_rating END,
    price             = CASE WHEN v_p ? 'price'            THEN (v_p ->> 'price')::numeric         ELSE price END,
    -- as productRow() in essAdmin.service.ts: '₹' + price in Indian grouping (toLocaleString('en-IN')), null when price is null
    price_display     = CASE WHEN v_p ? 'price' THEN
                          '₹' || rtrim(to_char((v_p ->> 'price')::numeric(12, 2), 'FM99,99,99,990.99'), '.')
                        ELSE price_display END,
    mrp               = CASE WHEN v_p ? 'mrp'              THEN (v_p ->> 'mrp')::numeric           ELSE mrp END,
    is_custom_quote   = CASE WHEN v_p ? 'isCustomQuote'    THEN (v_p ->> 'isCustomQuote')::boolean ELSE is_custom_quote END,
    description       = CASE WHEN v_p ? 'description'      THEN v_p ->> 'description'              ELSE description END,
    cooling_capacity  = CASE WHEN v_p ? 'coolingCapacity'  THEN v_p ->> 'coolingCapacity'          ELSE cooling_capacity END,
    power_consumption = CASE WHEN v_p ? 'powerConsumption' THEN v_p ->> 'powerConsumption'         ELSE power_consumption END,
    refrigerant       = CASE WHEN v_p ? 'refrigerant'      THEN v_p ->> 'refrigerant'              ELSE refrigerant END,
    noise_level       = CASE WHEN v_p ? 'noiseLevel'       THEN v_p ->> 'noiseLevel'               ELSE noise_level END,
    dimensions        = CASE WHEN v_p ? 'dimensions'       THEN v_p ->> 'dimensions'               ELSE dimensions END,
    key_features      = CASE WHEN NOT v_p ? 'keyFeatures' THEN key_features
                             WHEN jsonb_typeof(v_p -> 'keyFeatures') = 'null' THEN NULL
                             ELSE ARRAY(SELECT e FROM jsonb_array_elements_text(v_p -> 'keyFeatures') WITH ORDINALITY AS x(e, n) ORDER BY n) END,
    image_url         = CASE WHEN v_p ? 'imageUrl'         THEN v_p ->> 'imageUrl'                 ELSE image_url END,
    warranty          = CASE WHEN v_p ? 'warranty'         THEN v_p ->> 'warranty'                 ELSE warranty END,
    country_of_origin = CASE WHEN v_p ? 'countryOfOrigin'  THEN v_p ->> 'countryOfOrigin'          ELSE country_of_origin END,
    space_type        = CASE WHEN v_p ? 'spaceType'        THEN v_p ->> 'spaceType'                ELSE space_type END,
    ideal_for         = CASE WHEN v_p ? 'idealFor'         THEN v_p ->> 'idealFor'                 ELSE ideal_for END
  WHERE id = v_rev.product_id;

  -- Money rule on the RESULTING row (NEW: defaults plus payload; CHANGE: live values merged with the payload). No CHECK exists
  -- on ess_products, and approving is what publishes the listing. price <= 10000000; price > 0 unless is_custom_quote (price
  -- on request: 0 allowed); and when mrp is set and price > 0, price <= mrp. A refusal undoes the whole call.
  SELECT * INTO v_live FROM public.ess_products WHERE id = v_rev.product_id;
  IF v_live.price IS NULL OR v_live.price > 10000000 OR v_live.price < 0
     OR (v_live.price = 0 AND NOT coalesce(v_live.is_custom_quote, false))
     OR (v_live.mrp IS NOT NULL AND v_live.price > 0 AND v_live.price > v_live.mrp) THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: price must be above 0 (0 only for a custom quote), at most 10000000, and not above the mrp' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.ess_product_revisions
     SET status = 'APPROVED', before = v_before, reviewed_at = now(), reviewed_by = p_actor
   WHERE id = p_revision;

  RETURN jsonb_build_object('productId', v_rev.product_id, 'kind', v_rev.kind);
END;
$function$;

CREATE OR REPLACE FUNCTION public.reject_ess_product_revision(p_revision uuid, p_actor uuid, p_reason text, p_expected_updated_at timestamptz)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $function$
DECLARE
  v_rev public.ess_product_revisions%ROWTYPE;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: actor required' USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO v_rev FROM public.ess_product_revisions WHERE id = p_revision FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REVISION_NOT_FOUND: revision % does not exist', p_revision USING ERRCODE = 'P0001';
  END IF;
  IF v_rev.status <> 'SUBMITTED' THEN
    RAISE EXCEPTION 'NOT_SUBMITTED: revision % is %', p_revision, v_rev.status USING ERRCODE = 'P0001';
  END IF;
  IF v_rev.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'STALE_REVISION: revision % has changed since it was loaded', p_revision USING ERRCODE = 'P0001';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'REASON_REQUIRED: a rejection needs a reason' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.ess_product_revisions
     SET status = 'REJECTED', review_reason = btrim(p_reason), reviewed_at = now(), reviewed_by = p_actor
   WHERE id = p_revision;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.approve_ess_product_revision(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_ess_product_revision(uuid, uuid, timestamptz) TO service_role;
REVOKE EXECUTE ON FUNCTION public.reject_ess_product_revision(uuid, uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reject_ess_product_revision(uuid, uuid, text, timestamptz) TO service_role;

-- ============================================================================
-- 4. Store a website enquiry and its lines in one transaction (submit_web_intake)
-- ============================================================================
-- Called by the API server (service_role) only, one call per enquiry. Everything happens in the caller's transaction (for the
-- API: one request = one transaction), so an error at any step undoes the enquiry, every line and every outbox row the triggers
-- queued (trg_web_intakes_received). There is no compensating delete.
--   p_intake  the web_intakes insert row as intake.service.ts builds it (keys = its column names), plus client_request_id and
--             request_fingerprint. tracking_code, id and the timestamps come from the column defaults. If p_intake carries
--             client_request_id / request_fingerprint they must equal p_client_request_id / p_fingerprint (the parameters are what
--             is stored).
--   p_items   JSON array of web_intake_items rows (keys = its column names, without intake_id, which is set here). NULL or [] = no lines.
-- Result:
--   {"outcome": "NEW", "intakeNumber", "trackingCode", "status"}     stored now (also every call without p_client_request_id)
--   {"outcome": "REPLAY", "intakeNumber", "trackingCode", "status"}  this client_request_id is already stored, same fingerprint
--   {"outcome": "MISMATCH"}                                          this client_request_id is already stored, another fingerprint
--                                                                    (no other key: nothing about the stored enquiry is revealed)
-- Refusals: SQLSTATE P0001 'INVALID_PAYLOAD: ...' (not an object / array, a key that is not a column listed below, an id or
-- fingerprint in p_intake that differs from the parameters). A value the tables refuse raises the table's own error.
-- A second call with the same client_request_id while the first is still open waits on the unique index
-- uq_web_intakes_client_request, then reads the committed row (REPLAY / MISMATCH), or inserts if the first rolled back.
-- search_path is empty: every name is schema-qualified. The triggers it fires run with their own search_path.

CREATE OR REPLACE FUNCTION public.submit_web_intake(p_intake jsonb, p_items jsonb, p_client_request_id uuid, p_fingerprint text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  -- intake.service.ts createFromEss: the web_intakes insert row (matched_customer_id and customer_id only for a signed-in customer)
  c_intake_keys CONSTANT text[] := ARRAY[
    'intake_number', 'kind', 'status', 'source_channel', 'external_reference_id', 'contact_name', 'contact_phone', 'contact_email',
    'address_line', 'area', 'landmark', 'city', 'pincode', 'ac_type', 'ac_brand', 'ac_tonnage', 'ac_inverter', 'ac_age_years',
    'ac_units', 'catalog_service_code', 'amc_plan_code', 'message', 'preferred_date', 'preferred_slot', 'consent_privacy',
    'consent_marketing', 'privacy_notice_version', 'spam_score', 'client_ip_hash', 'matched_customer_id', 'customer_id',
    'client_request_id', 'request_fingerprint'];
  -- intake.service.ts BasketLineRow: the web_intake_items insert rows (intake_id is set here)
  c_item_keys CONSTANT text[] := ARRAY[
    'line_no', 'item_type', 'catalog_service_code', 'amc_plan_code', 'product_id', 'seller_id', 'item_name', 'quantity',
    'ac_type', 'ac_tonnage', 'ac_brand', 'notes', 'price_snapshot'];
  v_bad      text;
  v_id       uuid;
  v_number   text;
  v_tracking text;
  v_status   text;
  v_fp       text;
BEGIN
  IF pg_catalog.jsonb_typeof(p_intake) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: the enquiry must be a JSON object' USING ERRCODE = 'P0001';
  END IF;
  SELECT pg_catalog.string_agg(k, ', ' ORDER BY k) INTO v_bad
    FROM pg_catalog.jsonb_object_keys(p_intake) k WHERE k <> ALL (c_intake_keys);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: not an enquiry field: %', v_bad USING ERRCODE = 'P0001';
  END IF;
  IF (p_intake ? 'client_request_id' AND (p_intake ->> 'client_request_id')::uuid IS DISTINCT FROM p_client_request_id)
     OR (p_intake ? 'request_fingerprint' AND (p_intake ->> 'request_fingerprint') IS DISTINCT FROM p_fingerprint) THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: client_request_id / request_fingerprint in the enquiry differ from the parameters' USING ERRCODE = 'P0001';
  END IF;
  IF p_items IS NOT NULL AND pg_catalog.jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: the lines must be a JSON array' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(p_items) e WHERE pg_catalog.jsonb_typeof(e) IS DISTINCT FROM 'object') THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: every line must be a JSON object' USING ERRCODE = 'P0001';
  END IF;
  SELECT pg_catalog.string_agg(DISTINCT k, ', ' ORDER BY k) INTO v_bad
    FROM pg_catalog.jsonb_array_elements(p_items) e, pg_catalog.jsonb_object_keys(e) k WHERE k <> ALL (c_item_keys);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: not an enquiry line field: %', v_bad USING ERRCODE = 'P0001';
  END IF;

  -- 1. The enquiry. Without p_client_request_id the partial unique index never applies, so this is a plain insert (step 4).
  INSERT INTO public.web_intakes (
    intake_number, kind, status, source_channel, external_reference_id, contact_name, contact_phone, contact_email,
    address_line, area, landmark, city, pincode, ac_type, ac_brand, ac_tonnage, ac_inverter, ac_age_years,
    ac_units, catalog_service_code, amc_plan_code, message, preferred_date, preferred_slot, consent_privacy,
    consent_marketing, privacy_notice_version, spam_score, client_ip_hash, matched_customer_id, customer_id,
    client_request_id, request_fingerprint)
  SELECT
    r.intake_number, r.kind, r.status, r.source_channel, r.external_reference_id, r.contact_name, r.contact_phone, r.contact_email,
    r.address_line, r.area, r.landmark, r.city, r.pincode, r.ac_type, r.ac_brand, r.ac_tonnage, r.ac_inverter, r.ac_age_years,
    r.ac_units, r.catalog_service_code, r.amc_plan_code, r.message, r.preferred_date, r.preferred_slot, r.consent_privacy,
    r.consent_marketing, r.privacy_notice_version, r.spam_score, r.client_ip_hash, r.matched_customer_id, r.customer_id,
    p_client_request_id, p_fingerprint
  FROM pg_catalog.jsonb_populate_record(NULL::public.web_intakes, p_intake) r
  ON CONFLICT (client_request_id) WHERE client_request_id IS NOT NULL DO NOTHING
  RETURNING id, intake_number, tracking_code, status INTO v_id, v_number, v_tracking, v_status;

  IF v_id IS NULL THEN
    -- 3. This client_request_id is already stored (committed: ON CONFLICT waited for any open insert of it).
    SELECT w.intake_number, w.tracking_code, w.status, w.request_fingerprint INTO v_number, v_tracking, v_status, v_fp
      FROM public.web_intakes w WHERE w.client_request_id = p_client_request_id;
    IF NOT FOUND THEN
      -- The conflicting row was removed between the insert and this read: the caller may simply retry.
      RAISE EXCEPTION 'submit_web_intake: the enquiry with this client_request_id changed while being read; retry'
        USING ERRCODE = '40001';
    END IF;
    IF v_fp = p_fingerprint THEN
      RETURN pg_catalog.jsonb_build_object('outcome', 'REPLAY', 'intakeNumber', v_number, 'trackingCode', v_tracking, 'status', v_status);
    END IF;
    RETURN pg_catalog.jsonb_build_object('outcome', 'MISMATCH');
  END IF;

  -- 2. The lines, in the same transaction. Any failure here raises and undoes the enquiry and its receipt outbox row with it.
  INSERT INTO public.web_intake_items (
    intake_id, line_no, item_type, catalog_service_code, amc_plan_code, product_id, seller_id, item_name, quantity,
    ac_type, ac_tonnage, ac_brand, notes, price_snapshot)
  SELECT v_id, x.line_no, x.item_type, x.catalog_service_code, x.amc_plan_code, x.product_id, x.seller_id, x.item_name, x.quantity,
         x.ac_type, x.ac_tonnage, x.ac_brand, x.notes, x.price_snapshot
    FROM pg_catalog.jsonb_to_recordset(p_items) AS x(
           line_no integer, item_type text, catalog_service_code text, amc_plan_code text, product_id text, seller_id uuid,
           item_name text, quantity integer, ac_type text, ac_tonnage numeric, ac_brand text, notes text, price_snapshot jsonb);

  RETURN pg_catalog.jsonb_build_object('outcome', 'NEW', 'intakeNumber', v_number, 'trackingCode', v_tracking, 'status', v_status);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.submit_web_intake(jsonb, jsonb, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_web_intake(jsonb, jsonb, uuid, text) TO service_role;
