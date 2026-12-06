-- STAGING ONLY (eqhnaarawjbnjikajfpz). Never run on live. Everything is rolled back.
-- Checks migration 20261210000000_marketplace_r1.sql (S14 R1 marketplace database changes).
-- Sections are appended task by task; the expected row count below grows with them.
--   Section 1 (R1DB-01 .. R1DB-06): seller verification columns, enquiry hand-over columns, the website's per-form id,
--   and the trigger trg_sellers_guard (no delete, no seller_code change, ESS stays ACTIVE, other updates still work).
-- Every row the test creates is undone by the final ROLLBACK.
--
-- Run: node server/scripts/run-staging-sql-test.cjs supabase/tests/marketplace_r1.staging.sql
-- Output: rows (test, result PASS / FAIL). The runner fails on any FAIL or SKIP, or if the row count differs from the line below.
-- expect-rows: 6

BEGIN;
CREATE TEMP TABLE r (test text, result text);
GRANT ALL ON r TO anon, authenticated, service_role;

-- True if running p_sql raises an error with SQLSTATE p_state (and, if given, a message matching p_like).
CREATE FUNCTION pg_temp.raises(p_sql text, p_state text, p_like text DEFAULT '%') RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  RETURN false;
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE = p_state AND SQLERRM LIKE p_like;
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

SELECT test, result FROM r ORDER BY test;
ROLLBACK;
