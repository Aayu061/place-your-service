-- Undo 20261215000000_listing_legal_details.sql (S14 R1 PR 9): puts back the R1 approve_ess_product_revision (21 fields,
-- verbatim from 20261210000000_marketplace_r1.sql, with its grants) and drops ess_products.manufacturer_name,
-- manufacturer_address and consumer_care. Run it BEFORE 20261210_marketplace_r1_rollback.sql if both are ever needed, and
-- only after the API server is back on code that does not read or write the three fields.
-- Idempotent: a second run finds no column to check or drop, replaces the function with the same R1 body, and changes nothing.
-- Tests: supabase/tests/listing_legal_details_rollback.staging.sql (runs this file's body twice inside a rolled-back
-- transaction on staging), server/tests/listingLegalDetailsMigration.test.ts.
--
-- LOCKS. Right after BEGIN, before the data guard, public.ess_products and then public.ess_product_revisions are locked
-- ACCESS EXCLUSIVE (always in this order) and held until COMMIT or ROLLBACK, so nothing can write a new value between the
-- guard and the DROPs. lock_timeout (10s, this transaction only) bounds every wait: if a lock cannot be had in time, the
-- statement fails, the whole transaction is rolled back and nothing changes. Run it again when the database is quieter.
--
-- REFUSALS. The guard stops with an error (and changes nothing) if this rollback would lose data:
--   (a) any ess_products row with a value in manufacturer_name, manufacturer_address or consumer_care (dropping the column
--       deletes it);
--   (b) any DRAFT or SUBMITTED revision whose payload has a key manufacturerName, manufacturerAddress or consumerCare (the
--       21-field function would refuse to approve it: INVALID_PAYLOAD). Finished revisions (APPROVED, REJECTED, WITHDRAWN)
--       are history and stay as they are.
-- The message names each column / key and how many rows hold it. There is no force switch: after a checked backup and the
-- owner's approval, clear the values (or withdraw / edit the open revisions) in a separate transaction, then run this again.

BEGIN;

-- Locks (see LOCKS above). A table that does not exist is skipped.
SET LOCAL lock_timeout = '10s';
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.ess_products', 'public.ess_product_revisions']
  LOOP
    IF to_regclass(t) IS NOT NULL THEN
      EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', t);
    END IF;
  END LOOP;
END $$;

-- Guard (checked before anything changes, with the locks above held). A column that no longer exists (second run) is skipped.
DO $$
DECLARE
  n    bigint;
  c    text;
  k    text;
  lost text := '';
BEGIN
  -- (a) every column dropped below. Keep this list equal to the DROP COLUMN statements.
  FOREACH c IN ARRAY ARRAY['manufacturer_name', 'manufacturer_address', 'consumer_care']
  LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'ess_products' AND column_name = c) THEN
      EXECUTE format('SELECT count(*) FROM public.ess_products WHERE %I IS NOT NULL', c) INTO n;
      IF n > 0 THEN
        lost := lost || format(' %s product(s) hold ess_products.%s;', n, c);
      END IF;
    END IF;
  END LOOP;
  -- (b) open revisions that use a key the 21-field function does not know.
  IF to_regclass('public.ess_product_revisions') IS NOT NULL THEN
    FOREACH k IN ARRAY ARRAY['manufacturerName', 'manufacturerAddress', 'consumerCare']
    LOOP
      EXECUTE 'SELECT count(*) FROM public.ess_product_revisions
                WHERE status IN (''DRAFT'', ''SUBMITTED'') AND jsonb_typeof(payload) = ''object'' AND payload ? $1'
        INTO n USING k;
      IF n > 0 THEN
        lost := lost || format(' %s DRAFT/SUBMITTED revision(s) have the payload key %s;', n, k);
      END IF;
    END LOOP;
  END IF;

  IF lost <> '' THEN
    RAISE EXCEPTION 'rollback refused: it would lose data:% Nothing changed. See REFUSALS in this file''s header.', lost;
  END IF;
END $$;

-- 2. approve_ess_product_revision: back to the R1 function (21 fields), verbatim from 20261210000000_marketplace_r1.sql.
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

REVOKE EXECUTE ON FUNCTION public.approve_ess_product_revision(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_ess_product_revision(uuid, uuid, timestamptz) TO service_role;

-- 1. The three listing fields (every value is guarded above). Dropping a column drops its check.
ALTER TABLE public.ess_products DROP COLUMN IF EXISTS consumer_care;
ALTER TABLE public.ess_products DROP COLUMN IF EXISTS manufacturer_address;
ALTER TABLE public.ess_products DROP COLUMN IF EXISTS manufacturer_name;

COMMIT;
