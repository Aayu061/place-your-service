-- Undo 20261210000000_marketplace_r1.sql. Sections are undone in reverse order (the last section first).
-- Safe to run twice. Dropping a column drops its data, its check and its unique/foreign-key constraint.

-- Section 2 (the revisions table) holds the approval history. The rollback REFUSES (stops with an error, changes nothing) if any
-- APPROVED revision exists. To drop it anyway, set the flag first, in the same session as this file:
--     SET marketplace.force_rollback = 'on';      -- (or SET LOCAL after the BEGIN below, if you edit it in)
-- and take a backup of public.ess_product_revisions first: the rows are lost.

BEGIN;

-- 4. Store an enquiry and its lines in one transaction (the API server must be back on its earlier code first: PR 6 calls this)
DROP FUNCTION IF EXISTS public.submit_web_intake(jsonb, jsonb, uuid, text);

-- 3. Approve / reject functions
DROP FUNCTION IF EXISTS public.approve_ess_product_revision(uuid, uuid, timestamptz);
DROP FUNCTION IF EXISTS public.reject_ess_product_revision(uuid, uuid, text, timestamptz);

-- 2. Listing revisions table
-- (nested IF: the table is only looked at when it exists, so a second run after the table is gone does not fail)
DO $$
DECLARE n bigint;
BEGIN
  IF to_regclass('public.ess_product_revisions') IS NOT NULL
     AND coalesce(current_setting('marketplace.force_rollback', true), '') <> 'on' THEN
    EXECUTE 'SELECT count(*) FROM public.ess_product_revisions WHERE status = ''APPROVED''' INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION 'rollback refused: ess_product_revisions holds % APPROVED revision(s) (approval history). Back it up, then SET marketplace.force_rollback = ''on'' and run again.', n;
    END IF;
  END IF;
END $$;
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
