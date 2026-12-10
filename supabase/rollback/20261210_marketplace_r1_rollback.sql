-- Undo 20261210000000_marketplace_r1.sql. Sections are undone in reverse order (the last section first).
-- This repo file on its own is idempotent: a second run finds nothing to drop and changes nothing. (The generated LIVE
-- paste file wraps it in a guard that deliberately REFUSES a second run, "R1 is not applied", and changes nothing.)
-- Dropping a column drops its data, its check and its unique/foreign-key constraint.
--
-- LOCKS. Right after BEGIN, before the data guard, the four tables whose data the guard checks are locked ACCESS
-- EXCLUSIVE, always in this order: sellers, web_intakes, web_intake_items, ess_product_revisions (parents first).
-- The locks are held until COMMIT or ROLLBACK, so no other session can read or write those tables between the guard
-- and the DROPs. A writer that is already in progress is waited for, and its committed data is then seen by the guard.
-- lock_timeout (10s, this transaction only) bounds every wait: if a lock cannot be had in time, the statement fails,
-- the whole transaction is rolled back, and nothing changes. Run it again when the database is quieter.

-- REFUSALS. The guard below stops with an error (and changes nothing) if this rollback would destroy ANY data:
--   (a) any row in public.ess_product_revisions, whatever its status (DRAFT, SUBMITTED, APPROVED, REJECTED, WITHDRAWN):
--       the whole table is dropped, so pending work and the listing history would both be lost;
--   (b) a value in ANY column this file drops (the list in the guard must equal the DROP COLUMN statements below; a test
--       compares it with the columns the migration adds):
--       sellers: agreement_accepted_on, verified_at, verified_by, verification, reverify_due_on, status_reason,
--                created_from_intake_id (seller verification and operational records);
--       web_intake_items: seller_notified_at, seller_notified_by, quoted_via, close_reason, close_note (hand-over log);
--       web_intakes: client_request_id, request_fingerprint (the double-submit protection keys).
-- The message names each table/column and how many rows would lose data.
--
-- FORCE OVERRIDE (destructive: the data listed in the refusal is PERMANENTLY DELETED). Only after:
--   1. a fresh backup of the database has been taken AND its contents checked (the same backup procedure as for a release);
--   2. the owner has approved losing exactly the data the refusal message listed.
-- Then set BOTH settings in the same session as this file and reset them afterwards:
--     SET marketplace.force_rollback = 'on';
--     SET marketplace.force_rollback_backup = '<name of the checked backup, e.g. ESS-PYS_2026-12-10T081743Z>';
--     <run this file>
--     RESET marketplace.force_rollback; RESET marketplace.force_rollback_backup;
-- force_rollback must be exactly 'on'; any other value does not override. With 'on' but no (or a blank) backup name the
-- rollback is still refused. When forced, the guard raises a WARNING that names the data deleted and the backup.
-- A pooled runner (a new connection per statement) cannot keep a session SET: edit the two SET LOCAL lines below in instead
-- (they are gone at COMMIT, so nothing needs resetting).

BEGIN;
-- SET LOCAL marketplace.force_rollback = 'on';
-- SET LOCAL marketplace.force_rollback_backup = '<name of the checked backup>';

-- Locks (see LOCKS above). A table that no longer exists (second run) is skipped.
SET LOCAL lock_timeout = '10s';
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.sellers', 'public.web_intakes', 'public.web_intake_items', 'public.ess_product_revisions']
  LOOP
    IF to_regclass(t) IS NOT NULL THEN
      EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', t);
    END IF;
  END LOOP;
END $$;

-- Guard (checked before anything is dropped, with the locks above held). Each table / column is only looked at when it exists, so a second run does not fail.
DO $$
DECLARE
  forced boolean := coalesce(current_setting('marketplace.force_rollback', true), '') = 'on';
  backup text    := btrim(coalesce(current_setting('marketplace.force_rollback_backup', true), ''));
  n      bigint;
  q      text;
  t      record;
  c      record;
  lost   text := '';
BEGIN
  -- (a) listing revisions: every row, any status (the whole table is dropped below).
  IF to_regclass('public.ess_product_revisions') IS NOT NULL THEN
    EXECUTE 'SELECT coalesce(string_agg(status || '' '' || cnt, '', '' ORDER BY status), '''')
               FROM (SELECT status, count(*) AS cnt FROM public.ess_product_revisions GROUP BY status) s' INTO q;
    IF q <> '' THEN
      lost := lost || format(' ess_product_revisions holds listing revisions (%s);', q);
    END IF;
  END IF;
  -- (b) every column dropped below. Keep this list equal to the DROP COLUMN statements.
  FOR t IN
    SELECT * FROM (VALUES
      ('sellers', ARRAY['agreement_accepted_on', 'verified_at', 'verified_by', 'verification', 'reverify_due_on', 'status_reason', 'created_from_intake_id'], 'seller(s)'),
      ('web_intake_items', ARRAY['seller_notified_at', 'seller_notified_by', 'quoted_via', 'close_reason', 'close_note'], 'enquiry line(s)'),
      ('web_intakes', ARRAY['client_request_id', 'request_fingerprint'], 'enquiry(ies)')
    ) AS v(tbl, cols, what)
  LOOP
    FOR c IN
      SELECT column_name::text AS col FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = t.tbl AND column_name::text = ANY (t.cols)
       ORDER BY array_position(t.cols, column_name::text)
    LOOP
      EXECUTE format('SELECT count(*) FROM public.%I WHERE %I IS NOT NULL', t.tbl, c.col) INTO n;
      IF n > 0 THEN
        lost := lost || format(' %s %s hold %s.%s;', n, t.what, t.tbl, c.col);
      END IF;
    END LOOP;
  END LOOP;

  IF lost = '' THEN
    RETURN;
  END IF;
  IF forced AND backup <> '' THEN
    RAISE WARNING 'marketplace.force_rollback: PERMANENTLY DELETING:% Backup named by the operator: %', lost, backup;
    RETURN;
  END IF;
  IF forced THEN
    RAISE EXCEPTION 'rollback refused: marketplace.force_rollback is on but marketplace.force_rollback_backup does not name a checked backup. It would destroy:% Nothing changed.', lost;
  END IF;
  RAISE EXCEPTION 'rollback refused: it would destroy:% Nothing changed. To delete it anyway, follow FORCE OVERRIDE in this file''s header (checked backup + owner approval first).', lost;
END $$;

-- 4. Store an enquiry and its lines in one transaction (the API server must be back on its earlier code first: PR 6 calls this)
DROP FUNCTION IF EXISTS public.submit_web_intake(jsonb, jsonb, uuid, text);

-- 3. Approve / reject functions
DROP FUNCTION IF EXISTS public.approve_ess_product_revision(uuid, uuid, timestamptz);
DROP FUNCTION IF EXISTS public.reject_ess_product_revision(uuid, uuid, text, timestamptz);

-- 2. Listing revisions table (every row is guarded above)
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
