-- Phase 0.2: Historical Supabase Data API (set_config) query-count baseline monitoring
-- Non-destructive, idempotent. NEVER resets pg_stat_statements.
BEGIN;

CREATE TABLE IF NOT EXISTS public.supabase_query_count_baselines (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  stats_reset_at TIMESTAMPTZ,
  role_name TEXT NOT NULL DEFAULT 'service_role',
  set_config_calls BIGINT NOT NULL,
  calls_delta BIGINT,
  mean_exec_time_ms DOUBLE PRECISION,
  max_exec_time_ms DOUBLE PRECISION,
  sample_source TEXT NOT NULL DEFAULT 'pg_stat_statements'
);

CREATE INDEX IF NOT EXISTS idx_supabase_query_count_baselines_recorded_at
  ON public.supabase_query_count_baselines (recorded_at DESC);

ALTER TABLE public.supabase_query_count_baselines ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.supabase_query_count_baselines FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.supabase_query_count_baselines TO service_role;

CREATE OR REPLACE FUNCTION public.record_supabase_query_count_baseline()
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_stats_reset TIMESTAMPTZ;
  v_calls BIGINT;
  v_mean_ms DOUBLE PRECISION;
  v_max_ms DOUBLE PRECISION;
  v_prev_reset TIMESTAMPTZ;
  v_prev_calls BIGINT;
  v_delta BIGINT;
  v_inserted_id BIGINT;
  v_service_role_oid OID;
  v_stats_relation REGCLASS;
BEGIN
  IF to_regclass('extensions.pg_stat_statements') IS NULL
     AND to_regclass('public.pg_stat_statements') IS NULL THEN
    RAISE NOTICE 'pg_stat_statements is not installed; skipping baseline sample.';
    RETURN NULL;
  END IF;

  SELECT oid INTO v_service_role_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'service_role';

  -- Capture pg_stat_statements_info reset timestamp when available (PG 14+)
  v_stats_relation := COALESCE(to_regclass('extensions.pg_stat_statements_info'), to_regclass('public.pg_stat_statements_info'));
  IF v_stats_relation IS NOT NULL THEN
    EXECUTE format('SELECT stats_reset FROM %s', v_stats_relation) INTO v_stats_reset;
  END IF;

  -- Sum PostgREST set_config calls for service_role
  v_stats_relation := COALESCE(to_regclass('extensions.pg_stat_statements'), to_regclass('public.pg_stat_statements'));
  IF v_stats_relation IS NULL THEN
    RAISE EXCEPTION 'pg_stat_statements is unavailable';
  END IF;
  EXECUTE format(
    'SELECT COALESCE(SUM(pss.calls),0), CASE WHEN SUM(pss.calls)>0 THEN SUM(pss.total_exec_time)/SUM(pss.calls) ELSE 0 END, COALESCE(MAX(pss.max_exec_time),0) FROM %s AS pss WHERE pss.userid=$1 AND pss.query ILIKE ''%%set_config%%''',
    v_stats_relation
  ) INTO v_calls, v_mean_ms, v_max_ms USING v_service_role_oid;

  -- Read previous sample to compute safe delta without negative values across resets
  SELECT stats_reset_at, set_config_calls
  INTO v_prev_reset, v_prev_calls
  FROM public.supabase_query_count_baselines
  WHERE role_name = 'service_role'
  ORDER BY recorded_at DESC
  LIMIT 1;

  IF v_prev_calls IS NULL THEN
    v_delta := NULL;
  ELSIF v_stats_reset IS DISTINCT FROM v_prev_reset OR v_calls < v_prev_calls THEN
    -- Statistics were reset between samples; record NULL delta rather than a negative jump.
    v_delta := NULL;
  ELSE
    v_delta := v_calls - v_prev_calls;
  END IF;

  INSERT INTO public.supabase_query_count_baselines (
    stats_reset_at,
    role_name,
    set_config_calls,
    calls_delta,
    mean_exec_time_ms,
    max_exec_time_ms
  )
  VALUES (
    v_stats_reset,
    'service_role',
    v_calls,
    v_delta,
    v_mean_ms,
    v_max_ms
  )
  RETURNING id INTO v_inserted_id;

  -- Retain 14 days of baseline history
  DELETE FROM public.supabase_query_count_baselines
  WHERE recorded_at < now() - interval '14 days';

  RETURN v_inserted_id;
END;
$$;

REVOKE ALL ON FUNCTION public.record_supabase_query_count_baseline() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_supabase_query_count_baseline() TO service_role;

-- Helper view for burst detection (> 20,000 set_config requests in any 15-minute window)
CREATE OR REPLACE VIEW public.supabase_query_count_burst_alerts AS
SELECT
  recorded_at,
  stats_reset_at,
  set_config_calls,
  calls_delta,
  mean_exec_time_ms,
  max_exec_time_ms
FROM public.supabase_query_count_baselines
WHERE calls_delta > 20000
ORDER BY recorded_at DESC;

REVOKE ALL ON TABLE public.supabase_query_count_burst_alerts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.supabase_query_count_burst_alerts TO service_role;

-- Idempotently schedule the 15-minute pg_cron job if pg_cron is installed
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'orvexa-query-count-baseline-15m') THEN
      PERFORM cron.unschedule('orvexa-query-count-baseline-15m');
    END IF;
    PERFORM cron.schedule(
      'orvexa-query-count-baseline-15m',
      '*/15 * * * *',
      $job$SELECT public.record_supabase_query_count_baseline();$job$
    );
  ELSE
    RAISE NOTICE 'pg_cron extension is not installed; skipping cron scheduling.';
  END IF;
END;
$$;

COMMIT;
