-- Undo 20261210000000_marketplace_r1.sql. Sections are undone in reverse order (the last section first).
-- Safe to run twice. Dropping a column drops its data, its check and its unique/foreign-key constraint.

-- REFUSALS. The guard below stops with an error (and changes nothing) if this rollback would destroy data:
--   (a) any APPROVED row in public.ess_product_revisions (the approval history);
--   (b) any seller with a value in agreement_accepted_on, verified_at, verified_by or verification (seller verification records);
--   (c) any enquiry line with a value in seller_notified_at, seller_notified_by or close_reason (the seller hand-over log).
-- The message names what would be lost. To drop it anyway, take a backup of those tables/columns first, then set the flag in the
-- same session as this file, and reset it afterwards:
--     SET marketplace.force_rollback = 'on';
--     <run this file>
--     RESET marketplace.force_rollback;
-- A pooled runner (a new connection per statement) cannot keep a session SET: edit the SET LOCAL line below in instead (it is
-- gone at COMMIT, so nothing needs resetting). Any value other than 'on' does not override.

BEGIN;
-- SET LOCAL marketplace.force_rollback = 'on';

-- Guard (checked before anything is dropped). Each table / column is only looked at when it exists, so a second run does not fail.
DO $$
DECLARE
  n    bigint := 0;
  q    text;
  lost text := '';
BEGIN
  IF coalesce(current_setting('marketplace.force_rollback', true), '') = 'on' THEN
    RETURN;
  END IF;
  IF to_regclass('public.ess_product_revisions') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.ess_product_revisions WHERE status = ''APPROVED''' INTO n;
    IF n > 0 THEN
      lost := lost || format(' ess_product_revisions holds %s APPROVED revision(s) (approval history);', n);
    END IF;
  END IF;
  IF to_regclass('public.sellers') IS NOT NULL THEN
    n := 0;
    q := (SELECT 'SELECT count(*) FROM public.sellers WHERE ' || string_agg(quote_ident(column_name) || ' IS NOT NULL', ' OR ')
               FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'sellers'
                AND column_name IN ('agreement_accepted_on', 'verified_at', 'verified_by', 'verification'));
    IF q IS NOT NULL THEN
      EXECUTE q INTO n;
    END IF;
    IF coalesce(n, 0) > 0 THEN
      lost := lost || format(' %s seller(s) hold verification data (agreement_accepted_on, verified_at, verified_by, verification);', n);
    END IF;
  END IF;
  IF to_regclass('public.web_intake_items') IS NOT NULL THEN
    n := 0;
    q := (SELECT 'SELECT count(*) FROM public.web_intake_items WHERE ' || string_agg(quote_ident(column_name) || ' IS NOT NULL', ' OR ')
               FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'web_intake_items'
                AND column_name IN ('seller_notified_at', 'seller_notified_by', 'close_reason'));
    IF q IS NOT NULL THEN
      EXECUTE q INTO n;
    END IF;
    IF coalesce(n, 0) > 0 THEN
      lost := lost || format(' %s enquiry line(s) hold the seller hand-over log (seller_notified_at, seller_notified_by, close_reason);', n);
    END IF;
  END IF;
  IF lost <> '' THEN
    RAISE EXCEPTION 'rollback refused: it would destroy:% Back the data up, then SET marketplace.force_rollback = ''on'' and run again (RESET it afterwards).', lost;
  END IF;
END $$;

-- 4. Store an enquiry and its lines in one transaction (the API server must be back on its earlier code first: PR 6 calls this)
DROP FUNCTION IF EXISTS public.submit_web_intake(jsonb, jsonb, uuid, text);

-- 3. Approve / reject functions
DROP FUNCTION IF EXISTS public.approve_ess_product_revision(uuid, uuid, timestamptz);
DROP FUNCTION IF EXISTS public.reject_ess_product_revision(uuid, uuid, text, timestamptz);

-- 2. Listing revisions table (APPROVED rows are guarded above)
DROP TABLE IF EXISTS public.ess_product_revisions;
DROP FUNCTION IF EXISTS public.ess_product_revisions_finished_immutable();
DROP FUNCTION IF EXISTS public.ess_product_revisions_touch();

-- 1. Seller verification columns, enquiry hand-over columns, per-form id, seller guard
DROP TRIGGER IF EXISTS trg_sellers_guard ON public.sellers;
DROP FUNCTION IF EXISTS public.sellers_guard();

DROP INDEX IF EXISTS public.uq_web_intakes_client_request;
ALTER TABLE public.web_intakes DROP CONSTRAINT IF EXISTS web_intakes_client_request_pair_check;
ALTER TABLE public.web_intakes DROP COLUMN IF EXISTS request_fingerprint;
ALTER TABLE public.web_intakes DROP COLUMN IF EXISTS client_request_id;

ALTER TABLE public.web_intake_items DROP COLUMN IF EXISTS close_note;
ALTER TABLE public.web_intake_items DROP COLUMN IF EXISTS close_reason;
ALTER TABLE public.web_intake_items DROP COLUMN IF EXISTS quoted_via;
ALTER TABLE public.web_intake_items DROP COLUMN IF EXISTS seller_notified_by;
ALTER TABLE public.web_intake_items DROP COLUMN IF EXISTS seller_notified_at;

ALTER TABLE public.sellers DROP COLUMN IF EXISTS created_from_intake_id;
ALTER TABLE public.sellers DROP COLUMN IF EXISTS status_reason;
ALTER TABLE public.sellers DROP COLUMN IF EXISTS reverify_due_on;
ALTER TABLE public.sellers DROP COLUMN IF EXISTS verification;
ALTER TABLE public.sellers DROP COLUMN IF EXISTS verified_by;
ALTER TABLE public.sellers DROP COLUMN IF EXISTS verified_at;
ALTER TABLE public.sellers DROP COLUMN IF EXISTS agreement_accepted_on;

COMMIT;
