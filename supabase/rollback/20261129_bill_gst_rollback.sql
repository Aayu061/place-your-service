-- Undo 20261129000000_bill_gst.sql (S11c). Run only after the S11c code is reverted (that code calls
-- create_payment_record_with_tax and reads billing_settings).
--
-- WARNING: this drops the GST stored on every bill created since S11c. Invoices then go back to
-- "18% included" for all bills. Export the payments tax columns first if they may be needed:
--   select payment_number, tax_treatment, gst_rate_percent, supply_type, taxable_value, cgst_amount, sgst_amount, igst_amount
--   from public.payments where tax_treatment is not null;

BEGIN;
DROP FUNCTION IF EXISTS public.create_payment_record_with_tax(TEXT, UUID, UUID, UUID, UUID, JSONB);
DROP TRIGGER IF EXISTS trg_payments_tax_snapshot_guard ON public.payments;
DROP FUNCTION IF EXISTS public.guard_payment_tax_snapshot();
DROP TABLE IF EXISTS public.billing_settings;
ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_tax_snapshot_valid;
ALTER TABLE public.payments
  DROP COLUMN IF EXISTS tax_treatment,
  DROP COLUMN IF EXISTS gst_rate_percent,
  DROP COLUMN IF EXISTS supply_type,
  DROP COLUMN IF EXISTS taxable_value,
  DROP COLUMN IF EXISTS cgst_amount,
  DROP COLUMN IF EXISTS sgst_amount,
  DROP COLUMN IF EXISTS igst_amount;
COMMIT;
