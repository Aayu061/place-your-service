-- STAGING ONLY (eqhnaarawjbnjikajfpz). Never run on live. Everything is rolled back.
-- Checks migration 20261210000000_marketplace_r1.sql (S14 R1 marketplace database changes).
-- Sections are appended task by task; the expected row count below grows with them.
--   Section 1 (R1DB-01 .. R1DB-06): seller verification columns, enquiry hand-over columns, the website's per-form id,
--   and the trigger trg_sellers_guard (no delete, no seller_code change, ESS stays ACTIVE, other updates still work).
--   Section 2 (R1DB-10 .. R1DB-16): table ess_product_revisions: one open revision per product, finished rows (APPROVED, REJECTED,
--   WITHDRAWN) can never be changed or deleted by any role, updated_at is kept, no API-role access, RLS on with no policy, no FK to ess_products.
--   Section 3 (R1DB-20 .. R1DB-29): approve_ess_product_revision / reject_ess_product_revision: the only way a revision reaches
--   ess_products, in one transaction; every refusal code; nothing half-done on failure; one website refresh per approval;
--   execute for service_role only. All calls are made as service_role.
--   Section 4 (R1DB-30 .. R1DB-35): submit_web_intake: an enquiry and its lines are stored completely or not at all (a failing line
--   leaves no enquiry, line or outbox row); the same client_request_id is a REPLAY (same fingerprint) or a bare MISMATCH (another
--   fingerprint); without an id every call is NEW; execute for service_role only, SECURITY INVOKER, empty search_path.
-- Every row the test creates is undone by the final ROLLBACK.
--
-- Run: node server/scripts/run-staging-sql-test.cjs supabase/tests/marketplace_r1.staging.sql
-- Output: rows (test, result PASS / FAIL). The runner fails on any FAIL or SKIP, or if the row count differs from the line below.
-- expect-rows: 29

BEGIN;
CREATE TEMP TABLE r (test text, result text);
GRANT ALL ON r TO anon, authenticated, service_role;

-- True if running p_sql raises an error with SQLSTATE p_state (and, if given, a message matching p_like).
-- Isolated: whatever p_sql did (including a change that wrongly succeeded) is always rolled back, so a failing probe cannot
-- change what later rows see. p_sql may start with SET LOCAL ROLE ...; (undone with the rest).
CREATE FUNCTION pg_temp.raises(p_sql text, p_state text, p_like text DEFAULT '%') RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  BEGIN
    BEGIN
      EXECUTE p_sql;
      v_ok := false;
    EXCEPTION WHEN OTHERS THEN
      v_ok := (SQLSTATE = p_state AND SQLERRM LIKE p_like);
    END;
    RAISE EXCEPTION 'probe done' USING ERRCODE = 'R1P01';
  EXCEPTION WHEN SQLSTATE 'R1P01' THEN
    RETURN v_ok;
  END;
END;
$$;
-- True if running p_sql raises no error.
CREATE FUNCTION pg_temp.works(p_sql text) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  RETURN true;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;

-- Value of a one-value query, read with a fresh snapshot (a plain subquery in the same statement would not see changes
-- made by pg_temp.works).
CREATE FUNCTION pg_temp.val(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  EXECUTE p_sql INTO v;
  RETURN v;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;  -- e.g. the table does not exist yet: the comparison then fails instead of the whole test stopping
END;
$$;

-- Test rows: one extra seller, two enquiries, one enquiry line.
INSERT INTO public.sellers (id, seller_code, legal_name, status)
VALUES ('00000000-0000-0000-0000-0000000000a1', 'R1TEST', 'R1 test seller', 'ACTIVE');
INSERT INTO public.web_intakes (id, kind, contact_name, contact_phone, consent_privacy)
VALUES ('00000000-0000-0000-0000-0000000000b1', 'CONTACT', 'r1 test', '9999999999', true),
       ('00000000-0000-0000-0000-0000000000b2', 'CONTACT', 'r1 test 2', '9999999998', true);
INSERT INTO public.web_intake_items (id, intake_id, line_no, item_type, item_name)
VALUES ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000b1', 1, 'PRODUCT', 'r1 test item');

-- R1DB-01: new columns exist with the stated types; the seller guard trigger exists; sellers_guard is service_role-only
INSERT INTO r
SELECT 'R1DB-01 new seller, enquiry-line and enquiry columns exist with the stated types',
       CASE WHEN (SELECT count(*) FROM (VALUES
         ('sellers', 'agreement_accepted_on', 'date'),
         ('sellers', 'verified_at', 'timestamp with time zone'),
         ('sellers', 'verified_by', 'uuid'),
         ('sellers', 'verification', 'jsonb'),
         ('sellers', 'reverify_due_on', 'date'),
         ('sellers', 'status_reason', 'text'),
         ('sellers', 'created_from_intake_id', 'uuid'),
         ('web_intake_items', 'seller_notified_at', 'timestamp with time zone'),
         ('web_intake_items', 'seller_notified_by', 'uuid'),
         ('web_intake_items', 'quoted_via', 'text'),
         ('web_intake_items', 'close_reason', 'text'),
         ('web_intake_items', 'close_note', 'text'),
         ('web_intakes', 'client_request_id', 'uuid'),
         ('web_intakes', 'request_fingerprint', 'text')) v(t, c, ty)
         JOIN information_schema.columns ic
           ON ic.table_schema = 'public' AND ic.table_name = v.t AND ic.column_name = v.c AND ic.data_type = v.ty) = 14
        AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.sellers'::regclass AND contype = 'u'
                    AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.sellers'::regclass AND attname = 'created_from_intake_id')])
        AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.sellers'::regclass AND contype = 'f' AND confrelid = 'public.web_intakes'::regclass)
        AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.sellers'::regclass AND contype = 'f' AND confrelid = 'public.profiles'::regclass)
        AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.sellers'::regclass AND tgname = 'trg_sellers_guard' AND NOT tgisinternal)
        AND (SELECT proconfig = ARRAY['search_path=""'] FROM pg_proc WHERE oid = to_regprocedure('public.sellers_guard()'))
        -- sellers_guard: only service_role may execute it (anon, authenticated and PUBLIC hold nothing; live's default ACL
        -- would otherwise grant anon and authenticated EXECUTE when the function is created)
        AND to_regprocedure('public.sellers_guard()') IS NOT NULL
        AND NOT has_function_privilege('anon', 'public.sellers_guard()', 'EXECUTE')
        AND NOT has_function_privilege('authenticated', 'public.sellers_guard()', 'EXECUTE')
        AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                         WHERE p.oid = to_regprocedure('public.sellers_guard()') AND a.grantee = 0)
        AND has_function_privilege('service_role', 'public.sellers_guard()', 'EXECUTE')
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-02: no seller can be deleted (ESS, or any other)
INSERT INTO r
SELECT 'R1DB-02 deleting a seller is refused (ESS and any other)',
       CASE WHEN pg_temp.raises($q$DELETE FROM public.sellers WHERE seller_code = 'ESS'$q$, '23514', '%sellers_guard%')
             AND pg_temp.raises($q$DELETE FROM public.sellers WHERE seller_code = 'R1TEST'$q$, '23514', '%sellers_guard%')
             AND pg_temp.val($q$SELECT count(*) FROM public.sellers WHERE seller_code IN ('ESS', 'R1TEST')$q$) = '2'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-03: seller_code cannot change (ESS or any other); an update that keeps it still works
INSERT INTO r
SELECT 'R1DB-03 seller_code cannot be changed; updating other columns still works',
       CASE WHEN pg_temp.raises($q$UPDATE public.sellers SET seller_code = 'X1' WHERE is_first_party$q$, '23514', '%sellers_guard%')
             AND pg_temp.raises($q$UPDATE public.sellers SET seller_code = 'X2' WHERE seller_code = 'R1TEST'$q$, '23514', '%sellers_guard%')
             AND pg_temp.works($q$UPDATE public.sellers SET seller_code = seller_code, phone = '+91 1111111111', status_reason = 'ok' WHERE seller_code = 'R1TEST'$q$)
             AND pg_temp.val($q$SELECT phone FROM public.sellers WHERE seller_code = 'R1TEST'$q$) = '+91 1111111111'
             AND pg_temp.val($q$SELECT count(*) FROM public.sellers WHERE seller_code = 'ESS'$q$) = '1'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-04: ESS cannot leave ACTIVE; ESS other edits and status ACTIVE -> ACTIVE work; a non-ESS seller can be suspended
INSERT INTO r
SELECT 'R1DB-04 first-party seller cannot be suspended or un-flagged (and no second one made), but legitimate updates and other sellers still work',
       CASE WHEN pg_temp.raises($q$UPDATE public.sellers SET status = 'SUSPENDED' WHERE is_first_party$q$, '23514', '%sellers_guard%')
             AND pg_temp.raises($q$UPDATE public.sellers SET status = 'REJECTED' WHERE is_first_party$q$, '23514', '%sellers_guard%')
             AND pg_temp.raises($q$UPDATE public.sellers SET status = 'PENDING_REVIEW' WHERE is_first_party$q$, '23514', '%sellers_guard%')
             AND pg_temp.raises($q$UPDATE public.sellers SET is_first_party = false WHERE seller_code = 'ESS'$q$, '23514', '%sellers_guard%is_first_party%')
             AND pg_temp.raises($q$UPDATE public.sellers SET is_first_party = true WHERE seller_code = 'R1TEST'$q$, '23514', '%sellers_guard%is_first_party%')
             AND pg_temp.val($q$SELECT count(*) FROM public.sellers WHERE is_first_party AND seller_code = 'ESS' AND status = 'ACTIVE'$q$) = '1'
             AND pg_temp.val($q$SELECT count(*) FROM public.sellers WHERE is_first_party$q$) = '1'
             AND pg_temp.works($q$UPDATE public.sellers SET status = 'ACTIVE', return_policy = 'r1 test policy' WHERE is_first_party$q$)
             AND pg_temp.works($q$UPDATE public.sellers SET verified_at = now(), reverify_due_on = current_date WHERE is_first_party$q$)
             AND pg_temp.works($q$UPDATE public.sellers SET status = 'SUSPENDED', status_reason = 'r1 test' WHERE seller_code = 'R1TEST'$q$)
             AND pg_temp.val($q$SELECT status FROM public.sellers WHERE is_first_party$q$) = 'ACTIVE'
             AND pg_temp.val($q$SELECT status FROM public.sellers WHERE seller_code = 'R1TEST'$q$) = 'SUSPENDED'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-05: value rules on the enquiry-line and enquiry columns
INSERT INTO r
SELECT 'R1DB-05 close_reason, quoted_via, close_note, client_request_id and request_fingerprint rules hold',
       CASE WHEN pg_temp.raises($q$UPDATE public.web_intake_items SET close_reason = 'BAD' WHERE id = '00000000-0000-0000-0000-0000000000c1'$q$, '23514')
             AND pg_temp.raises($q$UPDATE public.web_intake_items SET quoted_via = 'BAD' WHERE id = '00000000-0000-0000-0000-0000000000c1'$q$, '23514')
             AND pg_temp.raises($q$UPDATE public.web_intake_items SET close_note = repeat('x', 501) WHERE id = '00000000-0000-0000-0000-0000000000c1'$q$, '23514')
             AND pg_temp.works($q$UPDATE public.web_intake_items SET close_reason = 'OTHER', quoted_via = 'SELLER', close_note = repeat('x', 500) WHERE id = '00000000-0000-0000-0000-0000000000c1'$q$)
             AND pg_temp.raises($q$UPDATE public.sellers SET status_reason = repeat('x', 501) WHERE seller_code = 'R1TEST'$q$, '23514')
             -- the same per-form id on two enquiries: unique violation
             AND pg_temp.works($q$UPDATE public.web_intakes SET client_request_id = '11111111-1111-4111-8111-111111111111', request_fingerprint = repeat('a', 64) WHERE id = '00000000-0000-0000-0000-0000000000b1'$q$)
             AND pg_temp.raises($q$UPDATE public.web_intakes SET client_request_id = '11111111-1111-4111-8111-111111111111', request_fingerprint = repeat('b', 64) WHERE id = '00000000-0000-0000-0000-0000000000b2'$q$, '23505')
             -- not a UUID
             AND pg_temp.raises($q$UPDATE public.web_intakes SET client_request_id = 'not-a-uuid', request_fingerprint = repeat('c', 64) WHERE id = '00000000-0000-0000-0000-0000000000b2'$q$, '22P02')
             -- an id without a fingerprint, a fingerprint without an id, and a malformed fingerprint
             AND pg_temp.raises($q$UPDATE public.web_intakes SET client_request_id = '22222222-2222-4222-8222-222222222222', request_fingerprint = NULL WHERE id = '00000000-0000-0000-0000-0000000000b2'$q$, '23514')
             AND pg_temp.raises($q$UPDATE public.web_intakes SET client_request_id = NULL, request_fingerprint = repeat('d', 64) WHERE id = '00000000-0000-0000-0000-0000000000b2'$q$, '23514')
             AND pg_temp.raises($q$UPDATE public.web_intakes SET client_request_id = '22222222-2222-4222-8222-222222222222', request_fingerprint = 'XYZ' WHERE id = '00000000-0000-0000-0000-0000000000b2'$q$, '23514')
             -- one seller per request
             AND pg_temp.works($q$UPDATE public.sellers SET created_from_intake_id = '00000000-0000-0000-0000-0000000000b1' WHERE seller_code = 'R1TEST'$q$)
             AND pg_temp.raises($q$UPDATE public.sellers SET created_from_intake_id = '00000000-0000-0000-0000-0000000000b1' WHERE is_first_party$q$, '23505')
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-06: the API roles hold no privilege on sellers, web_intakes and web_intake_items; service_role keeps access
INSERT INTO r
SELECT 'R1DB-06 anon and authenticated hold no privilege on sellers, web_intakes and web_intake_items; service_role keeps access',
       CASE WHEN NOT EXISTS (
              SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) who, unnest(ARRAY['sellers', 'web_intakes', 'web_intake_items']) t
               WHERE has_table_privilege(who, 'public.' || t, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                  OR has_any_column_privilege(who, 'public.' || t, 'SELECT, INSERT, UPDATE, REFERENCES'))
             AND (SELECT bool_and(has_table_privilege('service_role', 'public.' || t, 'SELECT, INSERT, UPDATE, DELETE'))
                    FROM unnest(ARRAY['sellers', 'web_intakes', 'web_intake_items']) t)
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== Section 2: ess_product_revisions (R1DB-10 .. R1DB-16)
-- The actor for created_by / reviewed_by: an existing profile (profiles.id references auth.users, so one cannot be invented here).
CREATE FUNCTION pg_temp.actor() RETURNS text LANGUAGE sql AS $$ SELECT id::text FROM public.profiles ORDER BY id LIMIT 1 $$;
-- Text of an INSERT into ess_product_revisions (built here, run by pg_temp.works / pg_temp.raises).
CREATE FUNCTION pg_temp.ins(p_product text, p_status text DEFAULT 'DRAFT', p_kind text DEFAULT 'NEW', p_author text DEFAULT 'STAFF',
                            p_seller text DEFAULT '00000000-0000-0000-0000-0000000000a1', p_created_by text DEFAULT NULL,
                            p_reason text DEFAULT NULL) RETURNS text LANGUAGE sql AS $$
  SELECT format($f$INSERT INTO public.ess_product_revisions (product_id, seller_id, kind, payload, status, author_kind, created_by, review_reason)
                   VALUES (%L, %L, %L, '{"name": "r1 test"}', %L, %L, %L, %L)$f$,
                p_product, p_seller, p_kind, p_status, p_author, coalesce(p_created_by, pg_temp.actor()), p_reason)
$$;

-- R1DB-10: one open (DRAFT or SUBMITTED) revision per product; finished ones do not count
INSERT INTO r
SELECT 'R1DB-10 a second open revision for one product is refused; finished revisions do not block a new one',
       CASE WHEN pg_temp.works(pg_temp.ins('r1-p10', 'DRAFT'))
             AND pg_temp.raises(pg_temp.ins('r1-p10', 'DRAFT'), '23505', '%uq_revisions_one_open%')
             AND pg_temp.raises(pg_temp.ins('r1-p10', 'SUBMITTED'), '23505', '%uq_revisions_one_open%')
             AND pg_temp.works(pg_temp.ins('r1-p10b', 'SUBMITTED'))
             AND pg_temp.raises(pg_temp.ins('r1-p10b', 'DRAFT'), '23505', '%uq_revisions_one_open%')
             AND pg_temp.works(pg_temp.ins('r1-p10c', 'APPROVED'))
             AND pg_temp.works(pg_temp.ins('r1-p10c', 'REJECTED'))
             AND pg_temp.works(pg_temp.ins('r1-p10c', 'WITHDRAWN'))
             AND pg_temp.works(pg_temp.ins('r1-p10c', 'DRAFT'))
             AND pg_temp.raises(pg_temp.ins('r1-p10c', 'SUBMITTED'), '23505', '%uq_revisions_one_open%')
             AND pg_temp.works($q$UPDATE public.ess_product_revisions SET status = 'WITHDRAWN' WHERE product_id = 'r1-p10' AND status = 'DRAFT'$q$)
             AND pg_temp.works(pg_temp.ins('r1-p10', 'DRAFT'))
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_product_revisions WHERE product_id = 'r1-p10'$q$) = '2'
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_product_revisions WHERE product_id = 'r1-p10c'$q$) = '4'
             AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'uq_revisions_one_open'
                           AND indexdef LIKE '%UNIQUE%(product_id)%' AND indexdef LIKE '%DRAFT%' AND indexdef LIKE '%SUBMITTED%')
             AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'ess_product_revisions'
                           AND indexdef LIKE '%(seller_id, status)%')
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-11: a finished row (APPROVED, REJECTED, WITHDRAWN) can never be updated, by any role, and cannot be reopened
INSERT INTO r
SELECT 'R1DB-11 an APPROVED, REJECTED or WITHDRAWN revision cannot be updated or reopened, by the owner or by service_role',
       CASE WHEN pg_temp.works(pg_temp.ins('r1-p11a', 'APPROVED'))
             AND pg_temp.works(pg_temp.ins('r1-p11r', 'REJECTED'))
             AND pg_temp.works(pg_temp.ins('r1-p11w', 'WITHDRAWN'))
             -- this test runs as the table owner
             AND (SELECT pg_get_userbyid(relowner) = current_user FROM pg_class WHERE oid = to_regclass('public.ess_product_revisions'))
             AND pg_temp.raises($q$UPDATE public.ess_product_revisions SET review_reason = 'edit' WHERE product_id = 'r1-p11a'$q$, '23514', '%ess_product_revisions%')
             AND pg_temp.raises($q$SET LOCAL ROLE service_role; UPDATE public.ess_product_revisions SET review_reason = 'edit' WHERE product_id = 'r1-p11a'$q$, '23514', '%ess_product_revisions%')
             AND pg_temp.raises($q$UPDATE public.ess_product_revisions SET payload = '{}' WHERE product_id = 'r1-p11a'$q$, '23514', '%ess_product_revisions%')
             -- reopening: finished -> DRAFT / SUBMITTED / another finished status
             AND pg_temp.raises($q$UPDATE public.ess_product_revisions SET status = 'DRAFT' WHERE product_id = 'r1-p11a'$q$, '23514', '%ess_product_revisions%')
             AND pg_temp.raises($q$SET LOCAL ROLE service_role; UPDATE public.ess_product_revisions SET status = 'DRAFT' WHERE product_id = 'r1-p11r'$q$, '23514', '%ess_product_revisions%')
             AND pg_temp.raises($q$UPDATE public.ess_product_revisions SET status = 'SUBMITTED' WHERE product_id = 'r1-p11w'$q$, '23514', '%ess_product_revisions%')
             AND pg_temp.raises($q$UPDATE public.ess_product_revisions SET status = 'APPROVED' WHERE product_id = 'r1-p11r'$q$, '23514', '%ess_product_revisions%')
             -- an update that changes nothing is refused too
             AND pg_temp.raises($q$UPDATE public.ess_product_revisions SET status = status WHERE product_id = 'r1-p11w'$q$, '23514', '%ess_product_revisions%')
             -- every row still as it was
             AND pg_temp.val($q$SELECT status || '/' || coalesce(review_reason, '-') FROM public.ess_product_revisions WHERE product_id = 'r1-p11a'$q$) = 'APPROVED/-'
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p11r'$q$) = 'REJECTED'
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p11w'$q$) = 'WITHDRAWN'
             AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass('public.ess_product_revisions') AND tgname = 'trg_revisions_finished_immutable' AND NOT tgisinternal)
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-12: a finished row cannot be deleted by any role; the table cannot be emptied; unfinished rows can be deleted
INSERT INTO r
SELECT 'R1DB-12 an APPROVED, REJECTED or WITHDRAWN revision cannot be deleted or truncated, by the owner or by service_role',
       CASE WHEN pg_temp.works(pg_temp.ins('r1-p12r', 'REJECTED'))
             AND pg_temp.works(pg_temp.ins('r1-p12a', 'APPROVED'))
             AND pg_temp.works(pg_temp.ins('r1-p12w', 'WITHDRAWN'))
             AND pg_temp.works(pg_temp.ins('r1-p12d', 'DRAFT'))
             AND pg_temp.raises($q$DELETE FROM public.ess_product_revisions WHERE product_id = 'r1-p12r'$q$, '23514', '%ess_product_revisions%')
             AND pg_temp.raises($q$SET LOCAL ROLE service_role; DELETE FROM public.ess_product_revisions WHERE product_id = 'r1-p12r'$q$, '23514', '%ess_product_revisions%')
             AND pg_temp.raises($q$DELETE FROM public.ess_product_revisions WHERE product_id = 'r1-p12a'$q$, '23514', '%ess_product_revisions%')
             AND pg_temp.raises($q$SET LOCAL ROLE service_role; DELETE FROM public.ess_product_revisions WHERE product_id = 'r1-p12w'$q$, '23514', '%ess_product_revisions%')
             AND pg_temp.raises($q$DELETE FROM public.ess_product_revisions WHERE product_id LIKE 'r1-p12%'$q$, '23514', '%ess_product_revisions%')
             AND pg_temp.raises($q$TRUNCATE public.ess_product_revisions$q$, '23514', '%ess_product_revisions%')
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_product_revisions WHERE product_id LIKE 'r1-p12%'$q$) = '4'
             AND pg_temp.works($q$DELETE FROM public.ess_product_revisions WHERE product_id = 'r1-p12d'$q$)
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_product_revisions WHERE product_id LIKE 'r1-p12%'$q$) = '3'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-13: the normal life of a revision works; column rules hold; updated_at moves on update
INSERT INTO r
SELECT 'R1DB-13 DRAFT -> SUBMITTED -> APPROVED and DRAFT -> WITHDRAWN work; updated_at is kept; column rules hold',
       CASE WHEN pg_temp.works(format($f$INSERT INTO public.ess_product_revisions (product_id, seller_id, kind, payload, created_by, created_at, updated_at)
                  VALUES ('r1-p13', '00000000-0000-0000-0000-0000000000a1', 'CHANGE', '{"price": 1}', %L, '2020-01-01', '2020-01-01')$f$, pg_temp.actor()))
             AND pg_temp.val($q$SELECT status || '/' || author_kind FROM public.ess_product_revisions WHERE product_id = 'r1-p13'$q$) = 'DRAFT/STAFF'
             AND pg_temp.val($q$SELECT updated_at < '2021-01-01' FROM public.ess_product_revisions WHERE product_id = 'r1-p13'$q$) = 'true'
             AND pg_temp.works(format($f$UPDATE public.ess_product_revisions SET status = 'SUBMITTED', submitted_at = now(), submitted_by = %L WHERE product_id = 'r1-p13'$f$, pg_temp.actor()))
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p13'$q$) = 'SUBMITTED'
             AND pg_temp.val($q$SELECT updated_at > '2021-01-01' FROM public.ess_product_revisions WHERE product_id = 'r1-p13'$q$) = 'true'
             AND pg_temp.works(format($f$UPDATE public.ess_product_revisions SET status = 'APPROVED', before = '{"price": 0}', reviewed_at = now(), reviewed_by = %L, review_reason = 'ok' WHERE product_id = 'r1-p13'$f$, pg_temp.actor()))
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p13'$q$) = 'APPROVED'
             AND pg_temp.works(pg_temp.ins('r1-p13w', 'DRAFT'))
             AND pg_temp.works($q$UPDATE public.ess_product_revisions SET status = 'WITHDRAWN' WHERE product_id = 'r1-p13w'$q$)
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p13w'$q$) = 'WITHDRAWN'
             -- column rules
             AND pg_temp.raises(pg_temp.ins('r1-p13x', 'BAD'), '23514')
             AND pg_temp.raises(pg_temp.ins('r1-p13x', 'DRAFT', 'BAD'), '23514')
             AND pg_temp.raises(pg_temp.ins('r1-p13x', 'DRAFT', 'NEW', 'BAD'), '23514')
             AND pg_temp.works(pg_temp.ins('r1-p13s', 'DRAFT', 'NEW', 'SELLER'))
             AND pg_temp.raises(pg_temp.ins('r1-p13x', 'DRAFT', 'NEW', 'STAFF', p_reason := repeat('x', 501)), '23514')
             AND pg_temp.works(pg_temp.ins('r1-p13y', 'REJECTED', 'NEW', 'STAFF', p_reason := repeat('x', 500)))
             AND pg_temp.raises(pg_temp.ins('r1-p13x', 'DRAFT', 'NEW', 'STAFF', p_seller := '00000000-0000-0000-0000-00000000ffff'), '23503')
             AND pg_temp.raises(pg_temp.ins('r1-p13x', 'DRAFT', 'NEW', 'STAFF', p_created_by := '00000000-0000-0000-0000-00000000ffff'), '23503')
             AND pg_temp.raises($q$INSERT INTO public.ess_product_revisions (product_id, seller_id, kind, payload, created_by)
                                    VALUES ('r1-p13x', '00000000-0000-0000-0000-0000000000a1', 'NEW', NULL, (SELECT id FROM public.profiles LIMIT 1))$q$, '23502')
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-14: anon, authenticated and PUBLIC have no access to the table or the trigger functions; service_role has
INSERT INTO r
SELECT 'R1DB-14 anon, authenticated and PUBLIC hold no privilege on ess_product_revisions or its trigger functions; service_role keeps access',
       CASE WHEN to_regclass('public.ess_product_revisions') IS NOT NULL
             AND NOT EXISTS (
              SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) who
               WHERE has_table_privilege(who, 'public.ess_product_revisions', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                  OR has_any_column_privilege(who, 'public.ess_product_revisions', 'SELECT, INSERT, UPDATE, REFERENCES'))
             AND NOT EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
                              WHERE c.oid = to_regclass('public.ess_product_revisions') AND a.grantee = 0)
             AND has_table_privilege('service_role', 'public.ess_product_revisions', 'SELECT, INSERT, UPDATE, DELETE')
             AND (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'ess_product_revisions\_%') = 2
             AND NOT EXISTS (
                   SELECT 1 FROM pg_proc p, unnest(ARRAY['anon', 'authenticated']) who
                    WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'ess_product_revisions\_%'
                      AND has_function_privilege(who, p.oid, 'EXECUTE'))
             AND NOT EXISTS (
                   SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                    WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'ess_product_revisions\_%' AND a.grantee = 0)
             AND (SELECT bool_and(has_function_privilege('service_role', p.oid, 'EXECUTE')) FROM pg_proc p
                   WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'ess_product_revisions\_%')
             -- both trigger functions run with an empty search_path
             AND (SELECT bool_and(p.proconfig = ARRAY['search_path=""']) FROM pg_proc p
                   WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'ess_product_revisions\_%')
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-15: row-level security is on and there is no policy
INSERT INTO r
SELECT 'R1DB-15 row-level security is on for ess_product_revisions and it has no policy',
       CASE WHEN (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.ess_product_revisions'))
             AND (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ess_product_revisions') = 0
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-16: removing a product leaves its revisions (no foreign key to ess_products)
INSERT INTO r
SELECT 'R1DB-16 deleting an ess_products row leaves its revisions (no foreign key on product_id)',
       CASE WHEN pg_temp.works($q$INSERT INTO public.ess_products (id, name) VALUES ('r1-p16', 'r1 test product')$q$)
             AND pg_temp.works(pg_temp.ins('r1-p16', 'REJECTED'))
             AND pg_temp.works(pg_temp.ins('r1-p16', 'DRAFT'))
             AND pg_temp.works($q$DELETE FROM public.ess_products WHERE id = 'r1-p16'$q$)
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id = 'r1-p16'$q$) = '0'
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_product_revisions WHERE product_id = 'r1-p16'$q$) = '2'
             AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.ess_product_revisions') AND contype = 'f'
                               AND confrelid = 'public.ess_products'::regclass)
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== Section 3: approve / reject a revision (R1DB-20 .. R1DB-29)
-- Test sellers: one ACTIVE, one SUSPENDED. Test products are created with updated_at 2020-01-01 so that a later update in this
-- same transaction (where now() does not move) still changes updated_at.
INSERT INTO public.sellers (id, seller_code, legal_name, status)
VALUES ('00000000-0000-0000-0000-0000000000a3', 'R1TEST3', 'R1 test seller 3', 'ACTIVE'),
       ('00000000-0000-0000-0000-0000000000a4', 'R1TEST4', 'R1 test seller 4', 'SUSPENDED');
INSERT INTO public.ess_products (id, name, seller_id, price, price_display, mrp, model_number, key_features, description, created_at, updated_at)
SELECT id, 'r1 test product ' || id, '00000000-0000-0000-0000-0000000000a3', 31490, '₹31,490', 40000, 'M1', '{old1,old2}', 'as live',
       '2020-01-01', '2020-01-01'
  FROM unnest(ARRAY['r1-p20x', 'r1-p21', 'r1-p21m', 'r1-p21s', 'r1-p24', 'r1-p26', 'r1-p27', 'r1-p29']) id;

-- A SUBMITTED (or p_status) revision; returns its id, or NULL if it could not be made.
CREATE FUNCTION pg_temp.rev(p_product text, p_kind text, p_payload text, p_seller text DEFAULT '00000000-0000-0000-0000-0000000000a3',
                            p_base text DEFAULT '2020-01-01', p_status text DEFAULT 'SUBMITTED') RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  EXECUTE format($f$INSERT INTO public.ess_product_revisions (product_id, seller_id, kind, payload, status, base_updated_at, created_by, submitted_at, submitted_by)
                    VALUES (%L, %L, %L, %L::jsonb, %L, %L, %L, now(), %L) RETURNING id::text$f$,
                 p_product, p_seller, p_kind, p_payload, p_status, CASE WHEN p_kind = 'CHANGE' THEN p_base END, pg_temp.actor(), pg_temp.actor())
    INTO v;
  RETURN v;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;
-- The revision of a product (the open one first) and its updated_at, as exact text.
CREATE FUNCTION pg_temp.rid(p_product text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.val(format($f$SELECT id::text FROM public.ess_product_revisions WHERE product_id = %L
                               ORDER BY (status IN ('DRAFT', 'SUBMITTED')) DESC, id LIMIT 1$f$, p_product))
$$;
CREATE FUNCTION pg_temp.ts(p_product text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.val(format($f$SELECT updated_at::text FROM public.ess_product_revisions WHERE id = %L$f$, pg_temp.rid(p_product)))
$$;
-- Text of an approve / reject call for a product's revision (expected updated_at: the current one unless given).
CREATE FUNCTION pg_temp.ap(p_product text, p_expected text DEFAULT NULL, p_use_current boolean DEFAULT true) RETURNS text LANGUAGE sql AS $$
  SELECT format($f$SELECT public.approve_ess_product_revision(%L, %L, %L)::text$f$,
                pg_temp.rid(p_product), pg_temp.actor(), CASE WHEN p_use_current THEN coalesce(p_expected, pg_temp.ts(p_product)) ELSE p_expected END)
$$;
CREATE FUNCTION pg_temp.rj(p_product text, p_reason text, p_expected text DEFAULT NULL) RETURNS text LANGUAGE sql AS $$
  SELECT format($f$SELECT 'done' FROM public.reject_ess_product_revision(%L, %L, %L, %L)$f$,
                pg_temp.rid(p_product), pg_temp.actor(), p_reason, coalesce(p_expected, pg_temp.ts(p_product)))
$$;
-- Runs p_sql as service_role and returns its value; NULL if it raised (then everything it did is rolled back).
-- p_sql must not call pg_temp functions (build it before).
CREATE FUNCTION pg_temp.svc(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  SET LOCAL ROLE service_role;
  EXECUTE p_sql INTO v;
  RESET ROLE;
  RETURN v;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;  -- the failed block's rollback also undoes SET LOCAL ROLE
END;
$$;
-- raises(), run as service_role. Codes are SQLSTATE P0001 with a message prefix 'CODE: '.
CREATE FUNCTION pg_temp.refused(p_sql text, p_code text) RETURNS boolean LANGUAGE sql AS $$
  SELECT pg_temp.raises('SET LOCAL ROLE service_role; ' || p_sql, 'P0001', p_code || ':%')
$$;
-- The live product as one text (to prove it did not change).
CREATE FUNCTION pg_temp.live(p_product text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.val(format($f$SELECT md5(to_jsonb(p)::text) FROM public.ess_products p WHERE id = %L$f$, p_product))
$$;
CREATE FUNCTION pg_temp.revstate(p_product text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.val(format($f$SELECT status || '/' || coalesce(before::text, '-') || '/' || coalesce(reviewed_by::text, '-') || '/' || updated_at
                               FROM public.ess_product_revisions WHERE id = %L$f$, pg_temp.rid(p_product)))
$$;
-- Website refresh rows queued in this transaction (the real trigger keys them by transaction id).
CREATE FUNCTION pg_temp.outbox() RETURNS integer LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.outbound_events WHERE event_type = 'ESS_REVALIDATE' AND idempotency_key = 'ess-revalidate:products:' || txid_current()
$$;

-- R1DB-20: approve NEW creates the live product from the payload, for the revision's seller
INSERT INTO r
SELECT 'R1DB-20 approving a NEW revision creates the product (revision seller, published, stock 0, price_display) and records before = {}',
       CASE WHEN pg_temp.rev('r1-p20', 'NEW', '{"name": "R1 test AC", "category": "new_ac", "brand": "Testbrand", "modelNumber": "T-1", "tonnage": "1.5",
                  "starRating": "5", "price": 31490, "mrp": 35000, "isCustomQuote": false, "description": "d", "coolingCapacity": "5 kW",
                  "powerConsumption": "1 kW", "refrigerant": "R32", "noiseLevel": "30 dB", "dimensions": "1x1", "keyFeatures": ["quiet", "fast"],
                  "imageUrl": "https://example.com/a.jpg", "warranty": "1 year", "countryOfOrigin": "India", "spaceType": "bedroom", "idealFor": "rooms"}') IS NOT NULL
             AND pg_temp.svc(pg_temp.ap('r1-p20'))::jsonb = '{"productId": "r1-p20", "kind": "NEW"}'
             AND pg_temp.val($q$SELECT concat_ws('|', name, category, brand, model_number, tonnage, star_rating, price, mrp, is_custom_quote, description,
                                  cooling_capacity, power_consumption, refrigerant, noise_level, dimensions, key_features, image_url, warranty,
                                  country_of_origin, space_type, ideal_for)
                                FROM public.ess_products WHERE id = 'r1-p20'$q$)
                 = 'R1 test AC|new_ac|Testbrand|T-1|1.5|5|31490.00|35000.00|f|d|5 kW|1 kW|R32|30 dB|1x1|{quiet,fast}|https://example.com/a.jpg|1 year|India|bedroom|rooms'
             AND pg_temp.val($q$SELECT concat_ws('|', seller_id, is_published, stock, in_stock, price_display) FROM public.ess_products WHERE id = 'r1-p20'$q$)
                 = '00000000-0000-0000-0000-0000000000a3|t|0|f|₹31,490'
             AND pg_temp.val(format($f$SELECT concat_ws('|', status, before, reviewed_by, reviewed_at IS NOT NULL) FROM public.ess_product_revisions WHERE id = %L$f$, pg_temp.rid('r1-p20')))
                 = 'APPROVED|{}|' || pg_temp.actor() || '|t'
             -- a missing key takes the column default; a NEW revision without a name is refused
             AND pg_temp.rev('r1-p20b', 'NEW', '{"name": "R1 minimal", "isCustomQuote": true}') IS NOT NULL
             AND pg_temp.svc(pg_temp.ap('r1-p20b'))::jsonb = '{"productId": "r1-p20b", "kind": "NEW"}'
             AND pg_temp.val($q$SELECT concat_ws('|', category, price, key_features, space_type, coalesce(price_display, 'null'), is_published)
                                FROM public.ess_products WHERE id = 'r1-p20b'$q$) = 'new_ac|0.00|{}|all|null|t'
             AND pg_temp.rev('r1-p20c', 'NEW', '{"brand": "no name"}') IS NOT NULL
             AND pg_temp.refused(pg_temp.ap('r1-p20c'), 'INVALID_PAYLOAD')
             -- NEW for an id that is already taken
             AND pg_temp.rev('r1-p20x', 'NEW', '{"name": "taken"}') IS NOT NULL
             AND pg_temp.refused(pg_temp.ap('r1-p20x'), 'PRODUCT_EXISTS')
             AND pg_temp.val($q$SELECT name FROM public.ess_products WHERE id = 'r1-p20x'$q$) = 'r1 test product r1-p20x'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-21: approve CHANGE writes exactly the payload columns and keeps the old values in before (camelCase, payload shape)
INSERT INTO r
SELECT 'R1DB-21 approving a CHANGE revision updates only the payload columns; before holds the old values of exactly those keys',
       CASE WHEN pg_temp.rev('r1-p21', 'CHANGE', '{"price": 100000, "mrp": 200000, "modelNumber": "M2", "keyFeatures": ["new1"]}') IS NOT NULL
             AND pg_temp.svc(pg_temp.ap('r1-p21'))::jsonb = '{"productId": "r1-p21", "kind": "CHANGE"}'
             AND pg_temp.val($q$SELECT concat_ws('|', price, price_display, model_number, key_features, mrp, name, description, seller_id, updated_at > '2021-01-01')
                                FROM public.ess_products WHERE id = 'r1-p21'$q$)
                 = '100000.00|₹1,00,000|M2|{new1}|200000.00|r1 test product r1-p21|as live|00000000-0000-0000-0000-0000000000a3|t'
             AND pg_temp.val(format($f$SELECT (before->>'price')::numeric = 31490 AND before->>'modelNumber' = 'M1' AND (before->>'mrp')::numeric = 40000 AND before->'keyFeatures' = '["old1", "old2"]'
                                              AND (SELECT count(*) FROM jsonb_object_keys(before)) = 4 AND status = 'APPROVED'
                                         FROM public.ess_product_revisions WHERE id = %L$f$, pg_temp.rid('r1-p21'))) = 'true'
             -- CHANGE for a product that was deleted
             AND pg_temp.rev('r1-p21m', 'CHANGE', '{"price": 1}') IS NOT NULL
             AND pg_temp.works($q$DELETE FROM public.ess_products WHERE id = 'r1-p21m'$q$)
             AND pg_temp.refused(pg_temp.ap('r1-p21m'), 'PRODUCT_MISSING')
             -- CHANGE by a seller who does not own the product
             AND pg_temp.rev('r1-p21s', 'CHANGE', '{"price": 1}', (SELECT id::text FROM public.sellers WHERE is_first_party)) IS NOT NULL
             AND pg_temp.refused(pg_temp.ap('r1-p21s'), 'SELLER_MISMATCH')
             AND pg_temp.val($q$SELECT price FROM public.ess_products WHERE id = 'r1-p21s'$q$) = '31490.00'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-22: a revision is approved once; a second call (or a DRAFT) is refused
INSERT INTO r
SELECT 'R1DB-22 approving the same revision twice: the second call raises NOT_SUBMITTED; a DRAFT cannot be approved',
       CASE WHEN pg_temp.rev('r1-p22', 'NEW', '{"name": "R1 twice", "price": 100}') IS NOT NULL
             AND pg_temp.svc(pg_temp.ap('r1-p22')) IS NOT NULL
             AND pg_temp.refused(pg_temp.ap('r1-p22'), 'NOT_SUBMITTED')
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id = 'r1-p22'$q$) = '1'
             AND pg_temp.rev('r1-p22d', 'NEW', '{"name": "R1 draft"}', p_status := 'DRAFT') IS NOT NULL
             AND pg_temp.refused(pg_temp.ap('r1-p22d'), 'NOT_SUBMITTED')
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id = 'r1-p22d'$q$) = '0'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-23: the caller must name the revision's exact updated_at; any later edit makes an older value stale
INSERT INTO r
SELECT 'R1DB-23 a stale or missing p_expected_updated_at raises STALE_REVISION; every revision update moves updated_at',
       CASE WHEN pg_temp.rev('r1-p23', 'NEW', '{"name": "R1 stale", "price": 100}') IS NOT NULL
             AND pg_temp.refused(pg_temp.ap('r1-p23', (pg_temp.ts('r1-p23')::timestamptz - interval '1 microsecond')::text), 'STALE_REVISION')
             AND pg_temp.refused(pg_temp.ap('r1-p23', NULL, false), 'STALE_REVISION')
             -- an edit after the reviewer loaded it: the old value is stale (updated_at moves even inside one transaction)
             AND pg_temp.val($q$SELECT 'saved' FROM (SELECT set_config('r1.t23', pg_temp.ts('r1-p23'), true)) x$q$) = 'saved'
             AND pg_temp.works($q$UPDATE public.ess_product_revisions SET payload = '{"name": "R1 stale 2", "price": 100}' WHERE product_id = 'r1-p23'$q$)
             AND pg_temp.ts('r1-p23') <> current_setting('r1.t23', true)
             AND pg_temp.refused(pg_temp.ap('r1-p23', current_setting('r1.t23', true)), 'STALE_REVISION')
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p23'$q$) = 'SUBMITTED'
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id = 'r1-p23'$q$) = '0'
             -- the current value works
             AND pg_temp.svc(pg_temp.ap('r1-p23'))::jsonb = '{"productId": "r1-p23", "kind": "NEW"}'
             AND pg_temp.val($q$SELECT name FROM public.ess_products WHERE id = 'r1-p23'$q$) = 'R1 stale 2'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-24: the live product changed after the revision was drafted
INSERT INTO r
SELECT 'R1DB-24 live product updated after drafting: LIVE_CHANGED, the revision stays SUBMITTED and the live row is untouched',
       CASE WHEN pg_temp.rev('r1-p24', 'CHANGE', '{"price": 1000}') IS NOT NULL
             AND pg_temp.works($q$UPDATE public.ess_products SET description = 'edited directly' WHERE id = 'r1-p24'$q$)
             AND pg_temp.val($q$SELECT 'saved' FROM (SELECT set_config('r1.l24', pg_temp.live('r1-p24'), true)) x$q$) = 'saved'
             AND pg_temp.refused(pg_temp.ap('r1-p24'), 'LIVE_CHANGED')
             AND pg_temp.live('r1-p24') = current_setting('r1.l24', true)
             AND pg_temp.val($q$SELECT price FROM public.ess_products WHERE id = 'r1-p24'$q$) = '31490.00'
             AND pg_temp.val($q$SELECT status || '/' || coalesce(before::text, '-') FROM public.ess_product_revisions WHERE product_id = 'r1-p24'$q$) = 'SUBMITTED/-'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-25: the seller is not ACTIVE
INSERT INTO r
SELECT 'R1DB-25 a revision of a SUSPENDED seller raises SELLER_NOT_ACTIVE and creates nothing',
       CASE WHEN pg_temp.rev('r1-p25', 'NEW', '{"name": "R1 suspended"}', '00000000-0000-0000-0000-0000000000a4') IS NOT NULL
             AND pg_temp.refused(pg_temp.ap('r1-p25'), 'SELLER_NOT_ACTIVE')
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id = 'r1-p25'$q$) = '0'
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p25'$q$) = 'SUBMITTED'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-26: a failure part-way leaves nothing half-done; payload keys outside the 21 listing fields are refused
INSERT INTO r
SELECT 'R1DB-26 a failing approval leaves the product and the revision unchanged; unknown payload keys raise INVALID_PAYLOAD',
       CASE WHEN pg_temp.rev('r1-p26', 'CHANGE', '{"price": 5000, "mrp": -1}') IS NOT NULL
             AND pg_temp.val($q$SELECT 'saved' FROM (SELECT set_config('r1.l26', pg_temp.live('r1-p26'), true), set_config('r1.r26', pg_temp.revstate('r1-p26'), true)) x$q$) = 'saved'
             AND pg_temp.svc(pg_temp.ap('r1-p26')) IS NULL
             AND pg_temp.raises('SET LOCAL ROLE service_role; ' || pg_temp.ap('r1-p26'), '23514')
             AND pg_temp.live('r1-p26') = current_setting('r1.l26', true)
             AND pg_temp.revstate('r1-p26') = current_setting('r1.r26', true)
             AND current_setting('r1.r26', true) LIKE 'SUBMITTED/-/-/%'
             -- NEW: the value cannot be read as a price; no product is left behind
             AND pg_temp.rev('r1-p26n', 'NEW', '{"name": "R1 bad price", "price": "not-a-number"}') IS NOT NULL
             AND pg_temp.svc(pg_temp.ap('r1-p26n')) IS NULL
             AND pg_temp.raises('SET LOCAL ROLE service_role; ' || pg_temp.ap('r1-p26n'), '22P02')
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id = 'r1-p26n'$q$) = '0'
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p26n'$q$) = 'SUBMITTED'
             -- keys outside the listing fields (a column name, a non-listing field, a typo), a non-object, an empty change
             AND pg_temp.rev('r1-p26k', 'NEW', '{"name": "R1 key", "price": 1, "seller_id": "00000000-0000-0000-0000-0000000000a4"}') IS NOT NULL
             AND pg_temp.refused(pg_temp.ap('r1-p26k'), 'INVALID_PAYLOAD')
             AND pg_temp.works($q$UPDATE public.ess_product_revisions SET payload = '{"name": "R1 key", "price": 1, "isPublished": false}' WHERE product_id = 'r1-p26k'$q$)
             AND pg_temp.refused(pg_temp.ap('r1-p26k'), 'INVALID_PAYLOAD')
             AND pg_temp.works($q$UPDATE public.ess_product_revisions SET payload = '{"name": "R1 key", "price": 1, "model_number": "x"}' WHERE product_id = 'r1-p26k'$q$)
             AND pg_temp.refused(pg_temp.ap('r1-p26k'), 'INVALID_PAYLOAD')
             AND pg_temp.works($q$UPDATE public.ess_product_revisions SET payload = '["name"]' WHERE product_id = 'r1-p26k'$q$)
             AND pg_temp.refused(pg_temp.ap('r1-p26k'), 'INVALID_PAYLOAD')
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id = 'r1-p26k'$q$) = '0'
             AND pg_temp.works($q$UPDATE public.ess_product_revisions SET payload = '{}' WHERE product_id = 'r1-p26'$q$)
             AND pg_temp.refused(pg_temp.ap('r1-p26'), 'INVALID_PAYLOAD')
             -- money rule on the resulting row: CHANGE price above the live mrp (40000) is refused, nothing changes
             AND pg_temp.works($q$UPDATE public.ess_product_revisions SET payload = '{"price": 40000.01}' WHERE product_id = 'r1-p26'$q$)
             AND pg_temp.refused(pg_temp.ap('r1-p26'), 'INVALID_PAYLOAD')
             AND pg_temp.live('r1-p26') = current_setting('r1.l26', true)
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p26'$q$) = 'SUBMITTED'
             -- NEW without a price (not a custom quote) would publish at 0: refused, no product left, revision still SUBMITTED
             AND pg_temp.rev('r1-p26m', 'NEW', '{"name": "R1 no price"}') IS NOT NULL
             AND pg_temp.refused(pg_temp.ap('r1-p26m'), 'INVALID_PAYLOAD')
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id = 'r1-p26m'$q$) = '0'
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p26m'$q$) = 'SUBMITTED'
             -- above 10000000 refused; 10000000 allowed; 0 refused unless custom quote; negative refused
             AND pg_temp.rev('r1-p26h', 'NEW', '{"name": "R1 too dear", "price": 10000000.01}') IS NOT NULL
             AND pg_temp.refused(pg_temp.ap('r1-p26h'), 'INVALID_PAYLOAD')
             AND pg_temp.works($q$UPDATE public.ess_product_revisions SET payload = '{"name": "R1 zero", "price": 0}' WHERE product_id = 'r1-p26h'$q$)
             AND pg_temp.refused(pg_temp.ap('r1-p26h'), 'INVALID_PAYLOAD')
             AND pg_temp.works($q$UPDATE public.ess_product_revisions SET payload = '{"name": "R1 neg", "price": -5, "isCustomQuote": true}' WHERE product_id = 'r1-p26h'$q$)
             AND pg_temp.refused(pg_temp.ap('r1-p26h'), 'INVALID_PAYLOAD')
             AND pg_temp.val($q$SELECT count(*) FROM public.ess_products WHERE id = 'r1-p26h'$q$) = '0'
             AND pg_temp.works($q$UPDATE public.ess_product_revisions SET payload = '{"name": "R1 max", "price": 10000000}' WHERE product_id = 'r1-p26h'$q$)
             AND pg_temp.svc(pg_temp.ap('r1-p26h'))::jsonb = '{"productId": "r1-p26h", "kind": "NEW"}'
             -- NEW custom quote without a price (price on request) is approved
             AND pg_temp.rev('r1-p26c', 'NEW', '{"name": "R1 on request", "isCustomQuote": true}') IS NOT NULL
             AND pg_temp.svc(pg_temp.ap('r1-p26c'))::jsonb = '{"productId": "r1-p26c", "kind": "NEW"}'
             AND pg_temp.val($q$SELECT is_custom_quote::text FROM public.ess_products WHERE id = 'r1-p26c'$q$) = 'true'
             -- a revision id that does not exist
             AND pg_temp.refused(format($f$SELECT public.approve_ess_product_revision(gen_random_uuid(), %L, now())::text$f$, pg_temp.actor()), 'REVISION_NOT_FOUND')
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-27: each approval queues exactly one website refresh, through the real trigger; a refused one queues none
INSERT INTO r
SELECT 'R1DB-27 each approval adds exactly one ESS_REVALIDATE outbox row (trg_ess_products_revalidate); a refused approval adds none',
       CASE WHEN pg_temp.rev('r1-p27', 'CHANGE', '{"price": 27000, "name": "R1 refresh"}') IS NOT NULL
             AND pg_temp.rev('r1-p27n', 'NEW', '{"name": "R1 refresh new", "price": 1}') IS NOT NULL
             AND pg_temp.rev('r1-p27x', 'NEW', '{"name": "R1 refused"}', '00000000-0000-0000-0000-0000000000a4') IS NOT NULL
             -- this transaction's earlier refresh row is removed so each call can be counted (the real key is per transaction)
             AND pg_temp.works($q$DELETE FROM public.outbound_events WHERE idempotency_key = 'ess-revalidate:products:' || txid_current()$q$)
             AND pg_temp.outbox() = 0
             AND pg_temp.svc(pg_temp.ap('r1-p27')) IS NOT NULL
             AND pg_temp.outbox() = 1
             AND pg_temp.val($q$SELECT payload->>'topic' FROM public.outbound_events WHERE idempotency_key = 'ess-revalidate:products:' || txid_current()$q$) = 'products'
             AND pg_temp.works($q$DELETE FROM public.outbound_events WHERE idempotency_key = 'ess-revalidate:products:' || txid_current()$q$)
             AND pg_temp.svc(pg_temp.ap('r1-p27n')) IS NOT NULL
             AND pg_temp.outbox() = 1
             AND pg_temp.works($q$DELETE FROM public.outbound_events WHERE idempotency_key = 'ess-revalidate:products:' || txid_current()$q$)
             AND pg_temp.svc(pg_temp.ap('r1-p27x')) IS NULL
             AND pg_temp.outbox() = 0
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-28: only service_role may run the two functions; they run with the caller's rights and an empty search_path
INSERT INTO r
SELECT 'R1DB-28 anon, authenticated and PUBLIC cannot execute approve / reject; service_role can; SECURITY INVOKER, search_path ""',
       CASE WHEN (SELECT count(*) FROM (VALUES (to_regprocedure('public.approve_ess_product_revision(uuid, uuid, timestamptz)')),
                                               (to_regprocedure('public.reject_ess_product_revision(uuid, uuid, text, timestamptz)'))) f(oid)
                   WHERE f.oid IS NOT NULL
                     AND NOT has_function_privilege('anon', f.oid, 'EXECUTE')
                     AND NOT has_function_privilege('authenticated', f.oid, 'EXECUTE')
                     AND has_function_privilege('service_role', f.oid, 'EXECUTE')
                     AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                      WHERE p.oid = f.oid AND a.grantee = 0)
                     AND (SELECT NOT prosecdef AND proconfig = ARRAY['search_path=""'] AND prorettype = CASE WHEN p.proname LIKE 'approve%' THEN 'jsonb'::regtype ELSE 'void'::regtype END
                            FROM pg_proc p WHERE p.oid = f.oid)) = 2
             AND pg_temp.rev('r1-p28', 'NEW', '{"name": "R1 anon"}') IS NOT NULL
             AND pg_temp.raises('SET LOCAL ROLE anon; ' || pg_temp.ap('r1-p28'), '42501')
             AND pg_temp.raises('SET LOCAL ROLE authenticated; ' || pg_temp.rj('r1-p28', 'no'), '42501')
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p28'$q$) = 'SUBMITTED'
             -- a NULL actor is refused (a finished revision must name its reviewer): approve leaves it SUBMITTED, reject raises too
             AND pg_temp.refused(format($f$SELECT public.approve_ess_product_revision(%L, NULL, %L)$f$, pg_temp.rid('r1-p28'), pg_temp.ts('r1-p28')), 'INVALID_PAYLOAD')
             AND pg_temp.refused(format($f$SELECT public.reject_ess_product_revision(%L, NULL, 'no', %L)$f$, pg_temp.rid('r1-p28'), pg_temp.ts('r1-p28')), 'INVALID_PAYLOAD')
             AND pg_temp.val($q$SELECT status FROM public.ess_product_revisions WHERE product_id = 'r1-p28'$q$) = 'SUBMITTED'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-29: reject needs a reason; it records the decision and leaves the live product alone
INSERT INTO r
SELECT 'R1DB-29 reject without a reason raises REASON_REQUIRED; with a reason the revision is REJECTED and the live product unchanged',
       CASE WHEN pg_temp.rev('r1-p29', 'CHANGE', '{"price": 1}') IS NOT NULL
             AND pg_temp.val($q$SELECT 'saved' FROM (SELECT set_config('r1.l29', pg_temp.live('r1-p29'), true)) x$q$) = 'saved'
             AND pg_temp.refused(pg_temp.rj('r1-p29', NULL), 'REASON_REQUIRED')
             AND pg_temp.refused(pg_temp.rj('r1-p29', '   '), 'REASON_REQUIRED')
             AND pg_temp.refused(pg_temp.rj('r1-p29', 'Photo is blurry', (pg_temp.ts('r1-p29')::timestamptz - interval '1 microsecond')::text), 'STALE_REVISION')
             AND pg_temp.svc(pg_temp.rj('r1-p29', 'Photo is blurry')) = 'done'
             AND pg_temp.val(format($f$SELECT concat_ws('|', status, review_reason, reviewed_by, reviewed_at IS NOT NULL, coalesce(before::text, '-'))
                                         FROM public.ess_product_revisions WHERE id = %L$f$, pg_temp.rid('r1-p29')))
                 = 'REJECTED|Photo is blurry|' || pg_temp.actor() || '|t|-'
             AND pg_temp.live('r1-p29') = current_setting('r1.l29', true)
             AND pg_temp.refused(pg_temp.rj('r1-p29', 'again'), 'NOT_SUBMITTED')
             AND pg_temp.refused(pg_temp.ap('r1-p29'), 'NOT_SUBMITTED')
             AND pg_temp.live('r1-p29') = current_setting('r1.l29', true)
       THEN 'PASS' ELSE 'FAIL' END;

-- ===== Section 4: submit_web_intake (R1DB-30 .. R1DB-35)
-- An enquiry as the API server builds it (intake.service.ts createFromEss: the web_intakes insert row, plus client_request_id
-- and request_fingerprint), and its lines (the web_intake_items rows, without intake_id). No email address: nothing can be sent.
CREATE FUNCTION pg_temp.intake(p_number text, p_crid text, p_fp text, p_kind text DEFAULT 'BASKET') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'intake_number', p_number, 'kind', p_kind, 'status', 'PENDING_REVIEW', 'source_channel', 'EXTREME_SALES_SERVICES',
    'external_reference_id', NULL, 'contact_name', 'R1 submit test', 'contact_phone', '9999999990', 'contact_email', NULL,
    'address_line', NULL, 'area', NULL, 'landmark', NULL, 'city', NULL, 'pincode', '400071',
    'ac_type', NULL, 'ac_brand', NULL, 'ac_tonnage', NULL, 'ac_inverter', NULL, 'ac_age_years', NULL, 'ac_units', 1,
    'catalog_service_code', NULL, 'amc_plan_code', NULL, 'message', 'R1 submit test', 'preferred_date', NULL, 'preferred_slot', NULL,
    'consent_privacy', true, 'consent_marketing', false, 'privacy_notice_version', NULL, 'spam_score', 0, 'client_ip_hash', NULL,
    'client_request_id', p_crid, 'request_fingerprint', p_fp)
$$;
-- Two lines; the second one's line_no can be set out of range (line_no BETWEEN 1 AND 50) to force a failure after the enquiry insert.
CREATE FUNCTION pg_temp.lines(p_second_line_no integer DEFAULT 2) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(
    jsonb_build_object('line_no', 1, 'item_type', 'PRODUCT', 'catalog_service_code', NULL, 'amc_plan_code', NULL, 'product_id', NULL,
                       'seller_id', '00000000-0000-0000-0000-0000000000a3', 'item_name', 'R1 submit line one', 'quantity', 2,
                       'ac_type', 'SPLIT', 'ac_tonnage', 1.5, 'ac_brand', NULL, 'notes', NULL,
                       'price_snapshot', jsonb_build_object('total', 31490, 'label', 'R1')),
    jsonb_build_object('line_no', p_second_line_no, 'item_type', 'PRODUCT', 'catalog_service_code', NULL, 'amc_plan_code', NULL, 'product_id', NULL,
                       'seller_id', NULL, 'item_name', 'R1 submit line two', 'quantity', 1,
                       'ac_type', NULL, 'ac_tonnage', NULL, 'ac_brand', NULL, 'notes', 'second', 'price_snapshot', NULL))
$$;
-- Text of a submit_web_intake call (built here, run by pg_temp.svc / pg_temp.raises).
CREATE FUNCTION pg_temp.sub(p_intake jsonb, p_items jsonb, p_crid text, p_fp text) RETURNS text LANGUAGE sql AS $$
  SELECT format($f$SELECT public.submit_web_intake(%L::jsonb, %L::jsonb, %L::uuid, %L)::text$f$, p_intake, p_items, p_crid, p_fp)
$$;
-- Enquiries, lines and WEB_INTAKE_RECEIVED outbox rows of the enquiries with this client_request_id, as 'enquiries/lines/outbox'.
CREATE FUNCTION pg_temp.stored(p_crid text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.val(format($f$SELECT (SELECT count(*) FROM public.web_intakes WHERE client_request_id = %1$L) || '/' ||
                                      (SELECT count(*) FROM public.web_intake_items i JOIN public.web_intakes w ON w.id = i.intake_id
                                        WHERE w.client_request_id = %1$L) || '/' ||
                                      (SELECT count(*) FROM public.outbound_events e JOIN public.web_intakes w ON w.id = e.aggregate_id
                                        WHERE w.client_request_id = %1$L AND e.event_type = 'WEB_INTAKE_RECEIVED')$f$, p_crid))
$$;
-- WEB_INTAKE_RECEIVED rows queued in this transaction (created_at = now(), the transaction start), and those of them whose enquiry
-- does not exist (an orphan receipt event: what the old compensating delete could leave behind).
CREATE FUNCTION pg_temp.receipts() RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.val($q$SELECT count(*) || '/' || count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM public.web_intakes w WHERE w.id = e.aggregate_id))
                          FROM public.outbound_events e WHERE e.event_type = 'WEB_INTAKE_RECEIVED' AND e.created_at = now()$q$)
$$;
-- A saved call result (set_config) as jsonb, and the sorted key list of a jsonb object; NULL instead of an error, so a bad value
-- fails the row and the rest of the file still runs.
CREATE FUNCTION pg_temp.res(p_name text) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  RETURN nullif(current_setting(p_name, true), '')::jsonb;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;
CREATE FUNCTION pg_temp.keys(p_json jsonb) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  RETURN (SELECT string_agg(k, ',' ORDER BY k) FROM jsonb_object_keys(p_json) k);
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- R1DB-30: NEW with 2 lines stores the enquiry, both lines and the receipt outbox row
INSERT INTO r
SELECT 'R1DB-30 submit_web_intake NEW with 2 lines stores 1 enquiry (id + fingerprint), 2 lines and its WEB_INTAKE_RECEIVED outbox row',
       CASE WHEN set_config('r1.s30', coalesce(pg_temp.svc(pg_temp.sub(pg_temp.intake('R1-SUB-30', '00000000-0000-0000-0000-0000000000d1', repeat('a', 64)),
                                                       pg_temp.lines(), '00000000-0000-0000-0000-0000000000d1', repeat('a', 64))), ''), true) <> ''
             AND pg_temp.res('r1.s30') ->> 'outcome' = 'NEW'
             AND pg_temp.keys(pg_temp.res('r1.s30')) = 'intakeNumber,outcome,status,trackingCode'
             AND pg_temp.res('r1.s30') ->> 'intakeNumber' = 'R1-SUB-30'
             AND pg_temp.res('r1.s30') ->> 'status' = 'PENDING_REVIEW'
             AND pg_temp.res('r1.s30') ->> 'trackingCode' ~ '^ESS-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$'
             AND pg_temp.stored('00000000-0000-0000-0000-0000000000d1') = '1/2/1'
             AND pg_temp.val($q$SELECT concat_ws('|', intake_number, tracking_code, kind, contact_name, phone_normalized, pincode, ac_units, consent_privacy,
                                                 consent_marketing, spam_score, request_fingerprint = repeat('a', 64))
                                 FROM public.web_intakes WHERE client_request_id = '00000000-0000-0000-0000-0000000000d1'$q$)
                 = concat_ws('|', 'R1-SUB-30', pg_temp.res('r1.s30') ->> 'trackingCode', 'BASKET', 'R1 submit test', '9999999990', '400071', '1',
                             't', 'f', '0', 't')
             AND pg_temp.val($q$SELECT string_agg(concat_ws('|', i.line_no, i.item_type, i.item_name, i.quantity, coalesce(i.seller_id::text, '-'),
                                                            coalesce(i.ac_type, '-'), coalesce(i.ac_tonnage::text, '-'), coalesce(i.notes, '-'),
                                                            coalesce(i.price_snapshot ->> 'total', '-'), i.line_status), ';' ORDER BY i.line_no)
                                 FROM public.web_intake_items i JOIN public.web_intakes w ON w.id = i.intake_id
                                WHERE w.client_request_id = '00000000-0000-0000-0000-0000000000d1'$q$)
                 = '1|PRODUCT|R1 submit line one|2|00000000-0000-0000-0000-0000000000a3|SPLIT|1.50|-|31490|PENDING;'
                   '2|PRODUCT|R1 submit line two|1|-|-|-|second|-|PENDING'
             AND pg_temp.val($q$SELECT concat_ws('|', e.status, e.aggregate_type, e.payload ->> 'intakeId' = w.id::text)
                                 FROM public.outbound_events e JOIN public.web_intakes w ON w.id = e.aggregate_id
                                WHERE w.client_request_id = '00000000-0000-0000-0000-0000000000d1' AND e.event_type = 'WEB_INTAKE_RECEIVED'$q$)
                 = 'PENDING|WEB_INTAKE|t'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-31: a failure after the enquiry insert (the 2nd line breaks line_no BETWEEN 1 AND 50) raises and leaves nothing behind
INSERT INTO r
SELECT 'R1DB-31 a line failing after the enquiry insert raises the line_no check; 0 enquiries, 0 lines, 0 outbox rows remain for that id',
       CASE WHEN set_config('r1.o31', pg_temp.receipts(), true) LIKE '%/0'
             AND pg_temp.raises('SET LOCAL ROLE service_role; '
                                || pg_temp.sub(pg_temp.intake('R1-SUB-31', '00000000-0000-0000-0000-0000000000d2', repeat('a', 64)),
                                               pg_temp.lines(51), '00000000-0000-0000-0000-0000000000d2', repeat('a', 64)),
                                '23514', '%web_intake_items_line_no_check%')
             AND pg_temp.stored('00000000-0000-0000-0000-0000000000d2') = '0/0/0'
             AND pg_temp.val($q$SELECT count(*) FROM public.web_intakes WHERE intake_number = 'R1-SUB-31'$q$) = '0'
             AND pg_temp.receipts() = current_setting('r1.o31')
             -- the same call with a valid second line then works: the failed attempt left nothing that blocks the id
             AND pg_temp.svc(pg_temp.sub(pg_temp.intake('R1-SUB-31', '00000000-0000-0000-0000-0000000000d2', repeat('a', 64)),
                                         pg_temp.lines(), '00000000-0000-0000-0000-0000000000d2', repeat('a', 64)))::jsonb ->> 'outcome' = 'NEW'
             AND pg_temp.stored('00000000-0000-0000-0000-0000000000d2') = '1/2/1'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-32: the same id and fingerprint again is a REPLAY of the first result, and stores nothing new
INSERT INTO r
SELECT 'R1DB-32 the same client_request_id and fingerprint again returns REPLAY with the first number, tracking code and status; still 1 enquiry, 2 lines',
       CASE WHEN set_config('r1.s32', coalesce(pg_temp.svc(pg_temp.sub(pg_temp.intake('R1-SUB-32', '00000000-0000-0000-0000-0000000000d1', repeat('a', 64)),
                                                       pg_temp.lines(), '00000000-0000-0000-0000-0000000000d1', repeat('a', 64))), ''), true) <> ''
             AND pg_temp.res('r1.s32')
                 = (pg_temp.res('r1.s30') - 'outcome') || '{"outcome": "REPLAY"}'::jsonb
             AND pg_temp.keys(pg_temp.res('r1.s32')) = 'intakeNumber,outcome,status,trackingCode'
             AND pg_temp.res('r1.s32') ->> 'intakeNumber' = 'R1-SUB-30'
             AND pg_temp.stored('00000000-0000-0000-0000-0000000000d1') = '1/2/1'
             AND pg_temp.val($q$SELECT count(*) FROM public.web_intakes WHERE intake_number = 'R1-SUB-32'$q$) = '0'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-33: the same id with another fingerprint is a MISMATCH that reveals nothing about the stored enquiry
INSERT INTO r
SELECT 'R1DB-33 the same client_request_id with another fingerprint returns exactly {"outcome":"MISMATCH"} (no other key); nothing changes',
       CASE WHEN set_config('r1.s33', coalesce(pg_temp.svc(pg_temp.sub(pg_temp.intake('R1-SUB-33', '00000000-0000-0000-0000-0000000000d1', repeat('b', 64)),
                                                       pg_temp.lines(), '00000000-0000-0000-0000-0000000000d1', repeat('b', 64))), ''), true) <> ''
             AND pg_temp.keys(pg_temp.res('r1.s33')) = 'outcome'
             AND pg_temp.res('r1.s33') = '{"outcome": "MISMATCH"}'::jsonb
             AND pg_temp.stored('00000000-0000-0000-0000-0000000000d1') = '1/2/1'
             AND pg_temp.val($q$SELECT (request_fingerprint = repeat('a', 64))::text FROM public.web_intakes
                                 WHERE client_request_id = '00000000-0000-0000-0000-0000000000d1'$q$) = 'true'
             AND pg_temp.val($q$SELECT count(*) FROM public.web_intakes WHERE intake_number = 'R1-SUB-33'$q$) = '0'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-34: without a client_request_id every call is a plain NEW (enquiry and lines in one go), as before
INSERT INTO r
SELECT 'R1DB-34 without client_request_id each call is NEW: enquiry (no id, no fingerprint), its lines and receipt; no lines also works',
       CASE WHEN pg_temp.svc(pg_temp.sub(pg_temp.intake('R1-SUB-34', NULL, NULL), pg_temp.lines(), NULL, NULL))::jsonb ->> 'outcome' = 'NEW'
             AND pg_temp.svc(pg_temp.sub(pg_temp.intake('R1-SUB-34B', NULL, NULL), pg_temp.lines(), NULL, NULL))::jsonb ->> 'outcome' = 'NEW'
             AND pg_temp.svc(pg_temp.sub(pg_temp.intake('R1-SUB-34C', NULL, NULL, 'CONTACT'), '[]', NULL, NULL))::jsonb ->> 'outcome' = 'NEW'
             AND pg_temp.val($q$SELECT string_agg(concat_ws('|', w.intake_number, w.client_request_id IS NULL, w.request_fingerprint IS NULL,
                                                            (SELECT count(*) FROM public.web_intake_items i WHERE i.intake_id = w.id),
                                                            (SELECT count(*) FROM public.outbound_events e
                                                              WHERE e.aggregate_id = w.id AND e.event_type = 'WEB_INTAKE_RECEIVED')), ';' ORDER BY w.intake_number)
                                 FROM public.web_intakes w WHERE w.intake_number LIKE 'R1-SUB-34%'$q$)
                 = 'R1-SUB-34|t|t|2|1;R1-SUB-34B|t|t|2|1;R1-SUB-34C|t|t|0|1'
       THEN 'PASS' ELSE 'FAIL' END;

-- R1DB-35: only service_role may run it; it runs with the caller's rights and an empty search_path
INSERT INTO r
SELECT 'R1DB-35 anon, authenticated and PUBLIC cannot execute submit_web_intake; service_role can; SECURITY INVOKER, search_path ""',
       CASE WHEN (SELECT count(*) FROM pg_proc p
                   WHERE p.oid = to_regprocedure('public.submit_web_intake(jsonb, jsonb, uuid, text)')
                     AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
                     AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
                     AND has_function_privilege('service_role', p.oid, 'EXECUTE')
                     AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0)
                     AND NOT p.prosecdef
                     AND p.proconfig = ARRAY['search_path=""']
                     AND p.prorettype = 'jsonb'::regtype) = 1
             AND pg_temp.raises('SET LOCAL ROLE anon; ' || pg_temp.sub(pg_temp.intake('R1-SUB-35', NULL, NULL), pg_temp.lines(), NULL, NULL), '42501')
             AND pg_temp.raises('SET LOCAL ROLE authenticated; ' || pg_temp.sub(pg_temp.intake('R1-SUB-35', NULL, NULL), pg_temp.lines(), NULL, NULL), '42501')
             AND pg_temp.val($q$SELECT count(*) FROM public.web_intakes WHERE intake_number = 'R1-SUB-35'$q$) = '0'
       THEN 'PASS' ELSE 'FAIL' END;

SELECT test, result FROM r ORDER BY test;
ROLLBACK;
