-- Undo of 20270101000000_visits_from_included_count.sql.
-- Put the older PYS server back FIRST: the new one reads these columns.
-- It stops by itself when a contract exists that the old rule would refuse, or when warranty visits exist:
-- removing those would lose information, so decide about them first.
-- The follow-up visit function keeps its repair: the older server works with it, and the old text only failed.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.service_schedules WHERE is_warranty) THEN
    RAISE EXCEPTION 'Warranty visits exist; decide what to do with them before this undo';
  END IF;
  IF EXISTS (SELECT 1 FROM public.amc_contracts
              WHERE frequency NOT IN ('MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'YEARLY')) THEN
    RAISE EXCEPTION 'Contracts exist that the old rule refuses';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.enforce_amc_cadence_allocation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  cadence_slots INTEGER;
  allocated_visits INTEGER;
BEGIN
  IF NEW.end_date < NEW.start_date THEN
    RAISE EXCEPTION 'AMC end date cannot precede start date'
      USING ERRCODE = '23514', CONSTRAINT = 'amc_contract_dates_ordered';
  END IF;

  cadence_slots := public.amc_cadence_slot_count(NEW.start_date, NEW.end_date, NEW.frequency);
  allocated_visits := COALESCE(NEW.dry_service_visits, 0)
    + COALESCE(NEW.jet_service_visits, 0)
    + COALESCE(NEW.pumpdown_service_visits, 0);

  IF NEW.total_visits <> cadence_slots THEN
    RAISE EXCEPTION 'Included visits (%) must match cadence dates (%)', NEW.total_visits, cadence_slots
      USING ERRCODE = '23514', CONSTRAINT = 'amc_total_visits_match_cadence';
  END IF;

  IF allocated_visits <> cadence_slots THEN
    RAISE EXCEPTION 'Service allocation (%) must match cadence dates (%)', allocated_visits, cadence_slots
      USING ERRCODE = '23514', CONSTRAINT = 'amc_allocation_matches_cadence';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_amc_cadence_allocation_invariant ON public.amc_contracts;
CREATE TRIGGER trg_amc_cadence_allocation_invariant
  BEFORE INSERT OR UPDATE OF start_date, end_date, frequency, total_visits,
    dry_service_visits, jet_service_visits, pumpdown_service_visits
  ON public.amc_contracts
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_amc_cadence_allocation();

DROP INDEX IF EXISTS public.uq_warranty_visit_per_asset;
ALTER TABLE public.service_schedules DROP CONSTRAINT IF EXISTS chk_schedule_warranty_visit;
ALTER TABLE public.service_schedules DROP COLUMN IF EXISTS is_warranty;
ALTER TABLE public.ac_assets DROP COLUMN IF EXISTS warranty_first_visit_date;
ALTER TABLE public.amc_contracts DROP COLUMN IF EXISTS first_visit_date;

COMMIT;
