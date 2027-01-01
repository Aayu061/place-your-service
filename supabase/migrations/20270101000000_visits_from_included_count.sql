-- Visits follow the "included visits" number, not a frequency (owner, 1 Jan 2027).
--
-- Before: the contract trigger compared the visits with a frequency. It knew only 4 of the 8 frequencies, so a
-- contract on a plan with visits every 2 or 4 months, or a one-time plan, was refused.
-- Now: any number of visits is accepted when Dry + Jet + Pumpdown add up to it. The server spreads the dates.
-- Also new: the free visits of a warranty become real visits (is_warranty).
-- Only adds columns and loosens one rule, so the server version before this one keeps working.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.amc_contracts ADD COLUMN IF NOT EXISTS first_visit_date DATE;
COMMENT ON COLUMN public.amc_contracts.first_visit_date IS
  'Day of the first visit; the others follow from it. NULL = the contract start date.';

ALTER TABLE public.ac_assets ADD COLUMN IF NOT EXISTS warranty_first_visit_date DATE;
COMMENT ON COLUMN public.ac_assets.warranty_first_visit_date IS
  'Day of the first free warranty visit. NULL = the visits are spread evenly inside the warranty.';

ALTER TABLE public.service_schedules ADD COLUMN IF NOT EXISTS is_warranty BOOLEAN NOT NULL DEFAULT FALSE;
COMMENT ON COLUMN public.service_schedules.is_warranty IS 'A free visit that comes with the warranty of the AC.';

ALTER TABLE public.service_schedules DROP CONSTRAINT IF EXISTS chk_schedule_warranty_visit;
ALTER TABLE public.service_schedules ADD CONSTRAINT chk_schedule_warranty_visit
  CHECK (NOT is_warranty OR (asset_id IS NOT NULL AND visit_number IS NOT NULL AND amc_id IS NULL));

-- The same warranty visit can never be planned twice.
CREATE UNIQUE INDEX IF NOT EXISTS uq_warranty_visit_per_asset
  ON public.service_schedules (asset_id, visit_number)
  WHERE is_warranty AND status <> 'CANCELLED';

CREATE OR REPLACE FUNCTION public.enforce_amc_cadence_allocation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  allocated_visits INTEGER;
BEGIN
  IF NEW.end_date < NEW.start_date THEN
    RAISE EXCEPTION 'AMC end date cannot precede start date'
      USING ERRCODE = '23514', CONSTRAINT = 'amc_contract_dates_ordered';
  END IF;

  IF NEW.first_visit_date IS NOT NULL
    AND (NEW.first_visit_date < NEW.start_date OR NEW.first_visit_date > NEW.end_date) THEN
    RAISE EXCEPTION 'First visit date must be inside the contract'
      USING ERRCODE = '23514', CONSTRAINT = 'amc_first_visit_inside_term';
  END IF;

  IF NEW.total_visits > NEW.end_date - COALESCE(NEW.first_visit_date, NEW.start_date) + 1 THEN
    RAISE EXCEPTION 'More visits (%) than days in the contract', NEW.total_visits
      USING ERRCODE = '23514', CONSTRAINT = 'amc_visits_fit_term';
  END IF;

  allocated_visits := COALESCE(NEW.dry_service_visits, 0)
    + COALESCE(NEW.jet_service_visits, 0)
    + COALESCE(NEW.pumpdown_service_visits, 0);

  IF allocated_visits <> NEW.total_visits THEN
    RAISE EXCEPTION 'Service allocation (%) must match included visits (%)',
      allocated_visits, NEW.total_visits
      USING ERRCODE = '23514', CONSTRAINT = 'amc_allocation_matches_visits';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_amc_cadence_allocation_invariant ON public.amc_contracts;
CREATE TRIGGER trg_amc_cadence_allocation_invariant
  BEFORE INSERT OR UPDATE OF start_date, end_date, first_visit_date, total_visits,
    dry_service_visits, jet_service_visits, pumpdown_service_visits
  ON public.amc_contracts
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_amc_cadence_allocation();

COMMIT;
