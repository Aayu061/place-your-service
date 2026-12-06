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
SET search_path TO 'public', 'pg_temp'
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
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  NEW.updated_at := now();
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
