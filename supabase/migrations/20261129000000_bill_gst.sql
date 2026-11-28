-- S11c: configurable GST on bills.
--
-- Additive only. Old bills keep NULL tax columns and are shown as "18% included, within the state"
-- (what the invoice email always said). New bills store a tax snapshot when they are created; the
-- snapshot is the invoice and can never be edited (part-payments do not touch it).
--
-- Order on release: after 20261128000000_customer_portal_v2.sql. Safe to run before the code that
-- uses it: old code keeps calling create_payment_record (unchanged) and its bills simply have no snapshot.

-- 1. Tax snapshot on each bill --------------------------------------------------------------------
ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS tax_treatment    TEXT,
  ADD COLUMN IF NOT EXISTS gst_rate_percent NUMERIC(5, 2),
  ADD COLUMN IF NOT EXISTS supply_type      TEXT,
  ADD COLUMN IF NOT EXISTS taxable_value    NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS cgst_amount      NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS sgst_amount      NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS igst_amount      NUMERIC(12, 2);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_tax_snapshot_valid') THEN
    ALTER TABLE public.payments ADD CONSTRAINT payments_tax_snapshot_valid CHECK (
      tax_treatment IS NULL
      OR (
        tax_treatment = 'NONE'
        AND COALESCE(gst_rate_percent, 0) = 0 AND supply_type IS NULL
        AND taxable_value = total_amount_due
        AND COALESCE(cgst_amount, 0) = 0 AND COALESCE(sgst_amount, 0) = 0 AND COALESCE(igst_amount, 0) = 0
      )
      OR (
        tax_treatment IN ('INCLUSIVE', 'EXCLUSIVE')
        AND gst_rate_percent > 0 AND gst_rate_percent <= 100
        AND supply_type IN ('INTRA', 'INTER')
        AND taxable_value >= 0 AND cgst_amount >= 0 AND sgst_amount >= 0 AND igst_amount >= 0
        AND taxable_value + cgst_amount + sgst_amount + igst_amount = total_amount_due
        AND ((supply_type = 'INTRA' AND igst_amount = 0) OR (supply_type = 'INTER' AND cgst_amount = 0 AND sgst_amount = 0))
      )
    );
  END IF;
END $$;

-- The snapshot is the issued invoice: once set it cannot change, and neither can the bill total.
CREATE OR REPLACE FUNCTION public.guard_payment_tax_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.tax_treatment IS NOT NULL AND (
       NEW.tax_treatment    IS DISTINCT FROM OLD.tax_treatment
    OR NEW.gst_rate_percent IS DISTINCT FROM OLD.gst_rate_percent
    OR NEW.supply_type      IS DISTINCT FROM OLD.supply_type
    OR NEW.taxable_value    IS DISTINCT FROM OLD.taxable_value
    OR NEW.cgst_amount      IS DISTINCT FROM OLD.cgst_amount
    OR NEW.sgst_amount      IS DISTINCT FROM OLD.sgst_amount
    OR NEW.igst_amount      IS DISTINCT FROM OLD.igst_amount
    OR NEW.total_amount_due IS DISTINCT FROM OLD.total_amount_due
  ) THEN
    RAISE EXCEPTION 'The GST details and total of an issued bill cannot be changed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_payment_tax_snapshot() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_payments_tax_snapshot_guard ON public.payments;
CREATE TRIGGER trg_payments_tax_snapshot_guard
  BEFORE UPDATE ON public.payments
  FOR EACH ROW EXECUTE FUNCTION public.guard_payment_tax_snapshot();

-- 2. GST settings (one row) -----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.billing_settings (
  id          SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  gst         JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  UUID REFERENCES public.profiles(id) ON DELETE SET NULL
);
ALTER TABLE public.billing_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.billing_settings FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.billing_settings TO service_role;

INSERT INTO public.billing_settings (id, gst)
VALUES (1, '{"homeStateCode":"27","allowedRates":[5,12,18,28],"defaults":{"SERVICE":{"treatment":"INCLUSIVE","ratePercent":18},"AMC":{"treatment":"INCLUSIVE","ratePercent":18},"OTHER":{"treatment":"INCLUSIVE","ratePercent":18}}}'::jsonb)
ON CONFLICT (id) DO NOTHING;

-- 3. Create a bill with its tax snapshot (the server works out the numbers; this checks and stores them)
CREATE OR REPLACE FUNCTION public.create_payment_record_with_tax(
  p_payment_number TEXT,
  p_customer_id UUID,
  p_service_request_id UUID,
  p_amc_id UUID,
  p_actor_profile_id UUID,
  p_tax JSONB
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  payment_id UUID;
  sr_customer UUID;
  amc_customer UUID;
  v_total NUMERIC := (p_tax->>'total')::numeric;
BEGIN
  IF v_total IS NULL OR v_total <= 0 OR NULLIF(BTRIM(p_payment_number), '') IS NULL THEN
    RAISE EXCEPTION 'Payment number and positive amount due are required' USING ERRCODE = '22023';
  END IF;
  IF p_service_request_id IS NOT NULL AND p_amc_id IS NOT NULL THEN
    RAISE EXCEPTION 'A payment record can reference either a service request or an AMC contract' USING ERRCODE = '22023';
  END IF;
  IF p_service_request_id IS NOT NULL THEN
    SELECT customer_id INTO sr_customer FROM public.service_requests WHERE id = p_service_request_id;
    IF sr_customer IS DISTINCT FROM p_customer_id THEN
      RAISE EXCEPTION 'Service request must belong to the selected customer'
        USING ERRCODE = '23514', CONSTRAINT = 'payment_service_request_customer';
    END IF;
  END IF;
  IF p_amc_id IS NOT NULL THEN
    SELECT customer_id INTO amc_customer FROM public.amc_contracts WHERE id = p_amc_id;
    IF amc_customer IS DISTINCT FROM p_customer_id THEN
      RAISE EXCEPTION 'AMC contract must belong to the selected customer'
        USING ERRCODE = '23514', CONSTRAINT = 'payment_amc_customer';
    END IF;
  END IF;

  -- payments_tax_snapshot_valid rejects any snapshot whose parts do not add up.
  INSERT INTO public.payments (
    payment_number, customer_id, service_request_id, amc_id, total_amount_due,
    tax_treatment, gst_rate_percent, supply_type, taxable_value, cgst_amount, sgst_amount, igst_amount
  ) VALUES (
    BTRIM(p_payment_number), p_customer_id, p_service_request_id, p_amc_id, v_total,
    p_tax->>'treatment', (p_tax->>'ratePercent')::numeric, NULLIF(p_tax->>'supplyType', ''),
    (p_tax->>'taxable')::numeric, (p_tax->>'cgst')::numeric, (p_tax->>'sgst')::numeric, (p_tax->>'igst')::numeric
  )
  RETURNING id INTO payment_id;

  INSERT INTO public.activity_logs (actor_profile_id, action, entity_type, entity_id, details)
  VALUES (p_actor_profile_id, 'PAYMENT_RECORD_CREATED', 'payment', payment_id,
    jsonb_build_object('paymentNumber', p_payment_number, 'customerId', p_customer_id, 'amountDue', v_total,
      'taxTreatment', p_tax->>'treatment', 'gstRatePercent', p_tax->>'ratePercent', 'supplyType', p_tax->>'supplyType'));
  RETURN payment_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_payment_record_with_tax(TEXT, UUID, UUID, UUID, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_payment_record_with_tax(TEXT, UUID, UUID, UUID, UUID, JSONB) TO service_role;
