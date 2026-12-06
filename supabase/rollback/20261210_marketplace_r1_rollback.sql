-- Undo 20261210000000_marketplace_r1.sql. Sections are undone in reverse order (the last section first).
-- Safe to run twice. Dropping a column drops its data, its check and its unique/foreign-key constraint.

BEGIN;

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
