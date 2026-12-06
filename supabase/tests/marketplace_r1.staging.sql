-- STAGING ONLY (eqhnaarawjbnjikajfpz). Never run on live. Everything is rolled back.
-- Checks migration 20261210000000_marketplace_r1.sql (S14 R1 marketplace database changes).
-- Sections are appended task by task; the expected row count below grows with them.
--   Section 1 (R1DB-01 .. R1DB-06): seller verification columns, enquiry hand-over columns, the website's per-form id,
--   and the trigger trg_sellers_guard (no delete, no seller_code change, ESS stays ACTIVE, other updates still work).
--   Section 2 (R1DB-10 .. R1DB-16): table ess_product_revisions: one open revision per product, finished rows (APPROVED, REJECTED,
--   WITHDRAWN) can never be changed or deleted by any role, updated_at is kept, no API-role access, RLS on with no policy, no FK to ess_products.
-- Every row the test creates is undone by the final ROLLBACK.
--
-- Run: node server/scripts/run-staging-sql-test.cjs supabase/tests/marketplace_r1.staging.sql
-- Output: rows (test, result PASS / FAIL). The runner fails on any FAIL or SKIP, or if the row count differs from the line below.
-- expect-rows: 13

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

-- R1DB-01: new columns exist with the stated types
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

-- R1DB-06: the API roles hold no privilege on sellers and web_intake_items; service_role keeps access
INSERT INTO r
SELECT 'R1DB-06 anon and authenticated hold no privilege on sellers and web_intake_items; service_role keeps access',
       CASE WHEN NOT EXISTS (
              SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) who, unnest(ARRAY['sellers', 'web_intake_items']) t
               WHERE has_table_privilege(who, 'public.' || t, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                  OR has_any_column_privilege(who, 'public.' || t, 'SELECT, INSERT, UPDATE, REFERENCES'))
             AND (SELECT bool_and(has_table_privilege('service_role', 'public.' || t, 'SELECT, INSERT, UPDATE, DELETE'))
                    FROM unnest(ARRAY['sellers', 'web_intake_items']) t)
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

SELECT test, result FROM r ORDER BY test;
ROLLBACK;
