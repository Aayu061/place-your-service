-- The keep-awake ping runs from 06:30 to 01:30 IST (01:00 to 19:59 UTC), so that nobody meets a sleeping API late in
-- the evening. Already applied on live by hand on 27 Dec 2026 (cron.alter_job), so running it again changes nothing.
-- Re-running replaces the job instead of duplicating it.
-- Undo: the same statements with '*/10 2-16 * * *'.
SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'pys-keep-awake';

SELECT cron.schedule(
  'pys-keep-awake',
  '*/10 1-19 * * *',
  $$SELECT net.http_get(url := 'https://place-your-service-api-sg.onrender.com/api/v1/health', timeout_milliseconds := 60000)$$
);
