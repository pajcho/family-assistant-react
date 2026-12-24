-- gcal-sync timer: call this database's own functions, not production's.
--
-- 20260608030000_schedule_gcal_sync.sql wrote production's address into the
-- job, so every database built from the migrations posted to production's
-- gcal-sync every 15 minutes. Production refused it (401, the cron secret did
-- not match), but only production should make that call.
--
-- The job is the same except for the address, which now comes from
-- edge_functions_base_url() (20260908141749_housekeeping_cron_and_pg_net.sql),
-- as in send_due_pushes(). Production reads it from its vault row
-- `functions_url`; a local database has no such row and calls its own kong.
-- The job runs as `postgres`, which owns that function, so the REVOKE on it
-- does not get in the way.

DO $$
DECLARE
  existing_jobid bigint;
BEGIN
  SELECT jobid INTO existing_jobid FROM cron.job WHERE jobname = 'gcal-sync-every-15-min';
  IF existing_jobid IS NOT NULL THEN
    PERFORM cron.unschedule(existing_jobid);
  END IF;
END $$;

SELECT cron.schedule(
  'gcal-sync-every-15-min',
  '*/15 * * * *',
  $cron$
    SELECT net.http_post(
      url := edge_functions_base_url() || '/gcal-sync',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'X-Cron-Secret', (
          SELECT decrypted_secret
          FROM vault.decrypted_secrets
          WHERE name = 'cron_secret'
        )
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 20000
    );
  $cron$
);
