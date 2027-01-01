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

-- Booking a follow-up visit with a technician always failed: start_time and end_time are text, and a date plus a
-- text is not allowed. Same function as in 20261105151827, with the two times read as times.
CREATE OR REPLACE FUNCTION public.create_service_report_follow_up(
  p_source_report_id UUID,
  p_schedule JSONB,
  p_source_item_ids UUID[],
  p_actor_profile_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  source_row public.service_reports%ROWTYPE;
  existing_schedule_status TEXT;
  new_schedule public.service_schedules%ROWTYPE;
  selected_asset_id UUID;
  item_count INTEGER;
  has_active_link BOOLEAN := FALSE;
BEGIN
  SELECT * INTO source_row
    FROM public.service_reports
    WHERE id = p_source_report_id
    FOR UPDATE;
  IF source_row.id IS NULL OR source_row.resolution_status NOT IN ('AWAITING_PARTS', 'AWAITING_REPAIR') THEN
    RAISE EXCEPTION 'Follow-up requires an unresolved parts or repair report'
      USING ERRCODE = '23514', CONSTRAINT = 'service_report_follow_up_source_pending';
  END IF;

  selected_asset_id := (p_schedule->>'asset_id')::UUID;
  IF selected_asset_id IS NULL OR COALESCE(cardinality(p_source_item_ids), 0) = 0 THEN
    RAISE EXCEPTION 'Follow-up requires an asset and at least one unresolved source item'
      USING ERRCODE = '23514', CONSTRAINT = 'service_report_follow_up_scope_required';
  END IF;
  IF cardinality(p_source_item_ids) <> (SELECT COUNT(DISTINCT item_id) FROM unnest(p_source_item_ids) AS u(item_id)) THEN
    RAISE EXCEPTION 'Follow-up source item ids must be unique'
      USING ERRCODE = '23514', CONSTRAINT = 'service_report_follow_up_scope_unique_items';
  END IF;

  SELECT COUNT(*) INTO item_count
    FROM public.service_report_items AS i
    JOIN public.service_report_assets AS a
      ON a.report_id = i.report_id AND a.asset_id = i.asset_id
    WHERE i.report_id = source_row.id
      AND i.id = ANY(p_source_item_ids)
      AND i.asset_id = selected_asset_id
      AND i.is_revisit_required
      AND NOT i.is_resolved
      AND a.asset_outcome IN ('PENDING_PARTS', 'PENDING_REPAIRS');
  IF item_count <> cardinality(p_source_item_ids) THEN
    RAISE EXCEPTION 'Follow-up items must be unresolved revisit items for the selected pending asset'
      USING ERRCODE = '23514', CONSTRAINT = 'service_report_follow_up_scope_pending_item';
  END IF;

  IF (p_schedule->>'customer_id')::UUID IS DISTINCT FROM source_row.customer_id
    OR (p_schedule->>'site_id')::UUID IS DISTINCT FROM source_row.site_id THEN
    RAISE EXCEPTION 'Follow-up schedule must match the source report customer and site'
      USING ERRCODE = '23514', CONSTRAINT = 'service_report_follow_up_scope_hierarchy';
  END IF;

  IF source_row.follow_up_schedule_id IS NOT NULL THEN
    SELECT status INTO existing_schedule_status
      FROM public.service_schedules WHERE id = source_row.follow_up_schedule_id;
    has_active_link := existing_schedule_status IS NOT NULL AND existing_schedule_status <> 'CANCELLED';
  END IF;
  IF has_active_link THEN
    RAISE EXCEPTION 'A follow-up appointment is already active for this report'
      USING ERRCODE = '23505', CONSTRAINT = 'service_report_follow_up_active';
  END IF;

  INSERT INTO public.service_schedules (
    schedule_number, amc_id, service_request_id, pm_obligation_id,
    customer_id, site_id, asset_id, scheduled_date, start_time, end_time,
    duration_minutes, technician_id, rescheduled_from_id, planned_service_type,
    status, is_system_generated, notes, created_by, updated_by
  )
  SELECT
    s.schedule_number, s.amc_id, s.service_request_id, s.pm_obligation_id,
    s.customer_id, s.site_id, s.asset_id, s.scheduled_date, s.start_time, s.end_time,
    s.duration_minutes, s.technician_id, s.rescheduled_from_id, s.planned_service_type,
    s.status, s.is_system_generated, s.notes, s.created_by, s.updated_by
  FROM jsonb_populate_record(NULL::public.service_schedules, p_schedule) AS s
  RETURNING * INTO new_schedule;

  INSERT INTO public.service_report_follow_up_scopes (
    follow_up_schedule_id, source_report_id, source_item_id, asset_id, created_by
  )
  SELECT new_schedule.id, source_row.id, i.id, i.asset_id, p_actor_profile_id
    FROM public.service_report_items AS i
    WHERE i.id = ANY(p_source_item_ids)
      AND i.report_id = source_row.id;

  IF new_schedule.technician_id IS NOT NULL THEN
    INSERT INTO public.service_assignments (
      service_schedule_id, service_request_id, technician_id, assigned_by,
      assigned_at, scheduled_start_time, scheduled_end_time, status
    ) VALUES (
      new_schedule.id, new_schedule.service_request_id, new_schedule.technician_id,
      p_actor_profile_id, NOW(),
      (new_schedule.scheduled_date + new_schedule.start_time::TIME) AT TIME ZONE 'UTC',
      (new_schedule.scheduled_date + new_schedule.end_time::TIME) AT TIME ZONE 'UTC',
      'ASSIGNED'
    );
  END IF;

  UPDATE public.service_reports
    SET follow_up_schedule_id = new_schedule.id,
        updated_by = p_actor_profile_id,
        updated_at = NOW()
    WHERE id = source_row.id;

  IF source_row.service_request_id IS NOT NULL THEN
    UPDATE public.service_requests
      SET status = CASE WHEN new_schedule.technician_id IS NULL THEN 'SCHEDULED' ELSE 'ASSIGNED' END,
          notes = 'Follow-up revisit scheduled (' || new_schedule.schedule_number || ') from Report #' || source_row.report_number,
          updated_by = p_actor_profile_id,
          updated_at = NOW()
      WHERE id = source_row.service_request_id;
  END IF;

  INSERT INTO public.activity_logs (
    actor_profile_id, action, entity_type, entity_id, details
  ) VALUES (
    p_actor_profile_id,
    'SERVICE_REPORT_FOLLOWUP_CREATED',
    'service_report',
    source_row.id,
    jsonb_build_object(
      'scheduleId', new_schedule.id,
      'scheduleNumber', new_schedule.schedule_number,
      'assetId', selected_asset_id,
      'sourceItemIds', to_jsonb(p_source_item_ids),
      'scheduledDate', new_schedule.scheduled_date
    )
  );

  RETURN jsonb_build_object('id', new_schedule.id, 'schedule_number', new_schedule.schedule_number);
END;
$$;

REVOKE ALL ON FUNCTION public.create_service_report_follow_up(UUID, JSONB, UUID[], UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_service_report_follow_up(UUID, JSONB, UUID[], UUID)
  TO service_role;

COMMIT;
