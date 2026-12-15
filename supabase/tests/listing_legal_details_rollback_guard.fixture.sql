-- STAGING ONLY. A --prelude that gives the rollback's guard something to refuse: one product with a value in
-- manufacturer_name and one DRAFT revision whose payload has the key consumerCare. Runs inside the test's transaction
-- (no transaction control) and is undone with it. Expected: the --prelude-body rollback after it stops with
-- "rollback refused: it would lose data: 1 product(s) hold ess_products.manufacturer_name; 1 DRAFT/SUBMITTED revision(s)
-- have the payload key consumerCare; Nothing changed. ..." and the runner exits 1 (see the rollback test's header).
INSERT INTO public.sellers (id, seller_code, legal_name, status)
VALUES ('00000000-0000-0000-0000-0000000009b1', 'R9GUARD', 'R9 guard seller', 'ACTIVE');
INSERT INTO public.ess_products (id, name, seller_id, price, manufacturer_name)
VALUES ('r9-guard-1', 'r9 guard product', '00000000-0000-0000-0000-0000000009b1', 100, 'Guard Mfg');
INSERT INTO public.ess_product_revisions (product_id, seller_id, kind, payload, status, created_by)
SELECT 'r9-guard-2', '00000000-0000-0000-0000-0000000009b1', 'NEW', '{"name": "r9 guard", "consumerCare": "care@example.com"}', 'DRAFT', id
  FROM public.profiles ORDER BY id LIMIT 1;
