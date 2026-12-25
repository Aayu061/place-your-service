-- Undo 20261220000000_seller_messages.sql (S14 R2.4): drops the message triggers and their functions,
-- apply_seller_change_request, seller_notifications, seller_change_requests, web_intake_items.customer_removed_at / _by, the
-- seller index on activity_logs, and the history row. Run it only after ESS-web and PYS are back on R2.3 code.
--
-- FIRST STEP OF ANY UNDO, before PYS goes back to R2.3 code: switch the seller area off (SELLER_PORTAL_ENABLED absent), and keep it
-- off while any web_intake_items.customer_removed_at is set. R2.3 code does not know that column, so with the seller area on it would
-- show the removed customers to the seller again.
--
-- Loses every seller message, read or not, and who read it. Listing decisions stay recorded in ess_product_revisions and
-- hand-over times in web_intake_items. Not recorded in their own table: late-price messages (ENQUIRY_OVERDUE) and earlier
-- suspend / reactivate changes (sellers holds only the current status; activity_logs has those made through the API, if the
-- log write worked). Export seller_notifications first if they matter.
-- Idempotent: a second run finds nothing to drop and changes nothing.
-- Tests: server/tests/sellerMessagesMigration.test.ts (PGlite: the refusals, then the R2.2 shape is back; a second run is harmless).
--
-- LOCKS. Right after BEGIN the tables are locked ACCESS EXCLUSIVE in a fixed order (revisions, enquiry lines, change requests,
-- sellers, activity log, messages) and held until COMMIT or ROLLBACK, so nothing can add a row between the guard and the DROPs.
-- lock_timeout (10s, this transaction only) bounds every wait: if a lock cannot be had in time the whole transaction is rolled
-- back and nothing changes. Run it again when the database is quieter.
--
-- REFUSALS. The guard stops with an error (and changes nothing) while
--   (a) public.seller_change_requests has any row (the record of who asked for and who decided a change), or
--   (b) any web_intake_items row has customer_removed_at set: dropping the column would show that customer to the seller again.
-- There is no force switch. To go on anyway, after a checked backup and the owner's approval, and only while the seller area is
-- switched off (SELLER_PORTAL_ENABLED absent), a DBA connected as postgres:
--   1. exports both lists and keeps the files (the second one is needed to hide the same customers again later):
--        \copy (SELECT * FROM public.seller_change_requests) TO 'seller_change_requests.csv' CSV HEADER
--        \copy (SELECT id, intake_id, seller_id, customer_removed_at, customer_removed_by FROM public.web_intake_items WHERE customer_removed_at IS NOT NULL) TO 'customer_removed.csv' CSV HEADER
--   2. clears them in a separate transaction:
--        DELETE FROM public.seller_change_requests;
--        UPDATE public.web_intake_items SET customer_removed_at = NULL, customer_removed_by = NULL
--         WHERE customer_removed_at IS NOT NULL;
--   3. runs this file again.

BEGIN;

SET LOCAL lock_timeout = '10s';
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.ess_product_revisions', 'public.web_intake_items', 'public.seller_change_requests',
                           'public.sellers', 'public.activity_logs', 'public.seller_notifications']
  LOOP
    IF to_regclass(t) IS NOT NULL THEN
      EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', t);
    END IF;
  END LOOP;
END $$;

-- Guard (checked before anything changes, with the locks above held). A table or column that is already gone is skipped.
DO $$
DECLARE
  n    bigint;
  lost text := '';
BEGIN
  IF to_regclass('public.seller_change_requests') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.seller_change_requests' INTO n;
    IF n > 0 THEN
      lost := lost || format(' %s row(s) in public.seller_change_requests;', n);
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'web_intake_items' AND column_name = 'customer_removed_at') THEN
    EXECUTE 'SELECT count(*) FROM public.web_intake_items WHERE customer_removed_at IS NOT NULL' INTO n;
    IF n > 0 THEN
      lost := lost || format(' %s web_intake_items row(s) with customer_removed_at set;', n);
    END IF;
  END IF;
  IF lost <> '' THEN
    RAISE EXCEPTION 'rollback refused: it would lose data:% Nothing changed. See REFUSALS in this file''s header.', lost;
  END IF;
END $$;

-- 1. Triggers on tables that stay (those on seller_change_requests go with it).
DROP TRIGGER IF EXISTS trg_revisions_notify_seller ON public.ess_product_revisions;
DROP TRIGGER IF EXISTS trg_web_intake_items_notify_seller ON public.web_intake_items;
DROP TRIGGER IF EXISTS trg_sellers_notify_status ON public.sellers;

-- 2. The tables (change requests are empty: guarded above). Their indexes, triggers and RLS go with them.
DROP TABLE IF EXISTS public.seller_change_requests;
DROP TABLE IF EXISTS public.seller_notifications;

-- 3. Functions.
DROP FUNCTION IF EXISTS public.apply_seller_change_request(uuid, uuid, timestamptz, jsonb);
DROP FUNCTION IF EXISTS public.seller_change_requests_decided_immutable();
DROP FUNCTION IF EXISTS public.notify_seller_change_request();
DROP FUNCTION IF EXISTS public.notify_seller_status();
DROP FUNCTION IF EXISTS public.notify_seller_enquiry();
DROP FUNCTION IF EXISTS public.notify_seller_listing();

-- 4. The columns (every value is guarded above; the foreign key goes with its column) and the index.
ALTER TABLE public.web_intake_items DROP CONSTRAINT IF EXISTS web_intake_items_customer_removed_pair_check;
ALTER TABLE public.web_intake_items DROP COLUMN IF EXISTS customer_removed_by;
ALTER TABLE public.web_intake_items DROP COLUMN IF EXISTS customer_removed_at;
DROP INDEX IF EXISTS public.idx_activity_logs_seller;

-- 5. Forget the migration in the history, so it counts as not applied.
DO $$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    EXECUTE $q$DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261220000000'$q$;
  END IF;
  IF to_regclass('public._staging_applied_migrations') IS NOT NULL THEN
    EXECUTE $q$DELETE FROM public._staging_applied_migrations WHERE name = '20261220000000_seller_messages.sql'$q$;
  END IF;
END $$;

COMMIT;
