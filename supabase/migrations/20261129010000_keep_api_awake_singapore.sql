-- The PYS API moved to Render Singapore on 29 Nov 2026 (place-your-service-api-sg); the Oregon service is suspended.
-- Points the keep-awake ping at the new address. Already applied on live by hand on 29 Nov 2026 (same statements),
-- so running it again changes nothing. Re-running replaces the job instead of duplicating it.
SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'pys-keep-awake';

SELECT cron.schedule(
  'pys-keep-awake',
  '*/10 2-16 * * *',
  $$SELECT net.http_get(url := 'https://place-your-service-api-sg.onrender.com/api/v1/health', timeout_milliseconds := 60000)$$
);
