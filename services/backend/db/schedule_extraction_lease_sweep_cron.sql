-- Phase 4.2: Schedule extraction job lease sweeping inside Postgres via pg_cron.
-- Prerequisite: public.sweep_expired_extraction_job_leases(INTEGER) must exist
-- (applied by npm run migrate:extraction-claim-hot-path).
BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.sweep_expired_extraction_job_leases(integer)') IS NULL THEN
    RAISE EXCEPTION 'public.sweep_expired_extraction_job_leases(integer) is missing. Run npm run migrate:extraction-claim-hot-path first.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    RAISE EXCEPTION 'pg_cron extension is not installed; cannot schedule database-side lease sweep.';
  END IF;

  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'orvexa-sweep-expired-extraction-leases-1m') THEN
    PERFORM cron.unschedule('orvexa-sweep-expired-extraction-leases-1m');
  END IF;

  PERFORM cron.schedule(
    'orvexa-sweep-expired-extraction-leases-1m',
    '* * * * *',
    $job$SELECT public.sweep_expired_extraction_job_leases(100);$job$
  );
END;
$$;

COMMIT;
