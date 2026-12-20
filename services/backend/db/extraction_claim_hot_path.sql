BEGIN;

CREATE OR REPLACE FUNCTION public.sweep_expired_extraction_job_leases(p_limit INTEGER DEFAULT 100)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  updated_count INTEGER;
BEGIN
  WITH expired AS (
    SELECT id
    FROM public.extraction_jobs
    WHERE status = 'claimed'
      AND lock_expires_at < now()
      AND retry_count + 1 >= max_retries
    ORDER BY lock_expires_at
    FOR UPDATE SKIP LOCKED
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 1000))
  )
  UPDATE public.extraction_jobs AS job
  SET status = 'dead_letter',
      retry_count = job.retry_count + 1,
      dead_letter_reason = COALESCE(job.dead_letter_reason, 'Worker lease expired after max retries.'),
      locked_at = NULL,
      lock_expires_at = NULL,
      updated_at = now()
  FROM expired
  WHERE job.id = expired.id;
  GET DIAGNOSTICS updated_count = ROW_COUNT;
  RETURN updated_count;
END;
$$;

REVOKE ALL ON FUNCTION public.sweep_expired_extraction_job_leases(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sweep_expired_extraction_job_leases(INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_extraction_job(
  p_worker_id TEXT,
  p_lease_seconds INTEGER DEFAULT 120
)
RETURNS public.extraction_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  claimed_job public.extraction_jobs%ROWTYPE;
  v_was_expired_lease BOOLEAN;
  v_next_retry_count INTEGER;
BEGIN
  SELECT * INTO claimed_job
  FROM public.extraction_jobs
  WHERE (
    status IN ('queued', 'failed_retryable')
    OR (status = 'claimed' AND lock_expires_at < now())
  )
  AND retry_count < max_retries
  ORDER BY created_at ASC
  FOR UPDATE SKIP LOCKED
  LIMIT 1;

  IF NOT FOUND THEN RETURN NULL; END IF;

  v_was_expired_lease := (claimed_job.status = 'claimed');
  v_next_retry_count := CASE WHEN v_was_expired_lease THEN claimed_job.retry_count + 1 ELSE claimed_job.retry_count END;

  UPDATE public.extraction_jobs
  SET status = 'claimed',
      attempt_id = claimed_job.attempt_id + 1,
      retry_count = v_next_retry_count,
      worker_id = p_worker_id,
      locked_at = now(),
      lock_expires_at = now() + make_interval(secs => GREATEST(30, p_lease_seconds)),
      updated_at = now()
  WHERE id = claimed_job.id
  RETURNING * INTO claimed_job;
  RETURN claimed_job;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_extraction_job(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_extraction_job(TEXT, INTEGER) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
