-- S14 R1 marketplace database changes (PR 1). Sections are appended task by task; every section is safe to run twice.
-- Rollback: supabase/rollback/20261210_marketplace_r1_rollback.sql (undoes the sections in reverse order).
-- Tests:    supabase/tests/marketplace_r1.staging.sql
-- New tables: RLS on, no policies, REVOKE ALL from anon and authenticated. New functions: EXECUTE for service_role only.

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
SET search_path TO 'public', 'pg_temp'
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
