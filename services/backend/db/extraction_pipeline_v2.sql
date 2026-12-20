-- ORVEXA Extraction Pipeline v2: State Machine, Tenant-Scoped Job Queue, & Case Reconciliation
-- Additive migration: preserves existing documents_metadata.status for backward compatibility.

ALTER TABLE public.documents_metadata
  ADD COLUMN IF NOT EXISTS pipeline_state TEXT NOT NULL DEFAULT 'RECEIVED'
  CHECK (pipeline_state IN (
    'RECEIVED',
    'QUARANTINED',
    'CLASSIFIED',
    'AWAITING_PASSWORD',
    'EXTRACTING',
    'EXTRACTED',
    'VALIDATED',
    'NEEDS_REVIEW',
    'APPROVED',
    'EXPORTED',
    'FAILED_RETRYABLE',
    'FAILED_TERMINAL'
  ));

CREATE TABLE IF NOT EXISTS public.document_state_transitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id UUID NOT NULL,
  client_id UUID NOT NULL,
  document_id UUID NOT NULL REFERENCES public.documents_metadata(id) ON DELETE CASCADE,
  from_state TEXT,
  to_state TEXT NOT NULL,
  actor_id UUID,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_doc_state_transitions_doc_id
  ON public.document_state_transitions (document_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.extraction_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id UUID NOT NULL,
  client_id UUID NOT NULL,
  document_id UUID NOT NULL REFERENCES public.documents_metadata(id) ON DELETE CASCADE,
  assessment_year TEXT,
  doc_sha256 TEXT NOT NULL,
  pipeline_version TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('INTAKE', 'CLASSIFY', 'EXTRACT', 'VALIDATE')),
  config_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued',
    'claimed',
    'completed',
    'failed_retryable',
    'dead_letter',
    'awaiting_password'
  )),
  attempt_id BIGINT NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 3,
  worker_id TEXT,
  locked_at TIMESTAMPTZ,
  lock_expires_at TIMESTAMPTZ,
  dead_letter_reason TEXT,
  artifact_storage_path TEXT,
  artifact_sha256 TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (firm_id, document_id, doc_sha256, pipeline_version, stage, config_hash)
);

CREATE INDEX IF NOT EXISTS idx_extraction_jobs_claimable
  ON public.extraction_jobs (status, lock_expires_at, created_at)
  WHERE status IN ('queued', 'failed_retryable', 'claimed');

ALTER TABLE public.extraction_jobs
  ADD COLUMN IF NOT EXISTS assessment_year TEXT;

CREATE TABLE IF NOT EXISTS public.reconciliation_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id UUID NOT NULL,
  client_id UUID NOT NULL,
  fy TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'claimed', 'completed', 'failed', 'dead_letter')),
  attempt_id BIGINT NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 3,
  worker_id TEXT,
  locked_at TIMESTAMPTZ,
  lock_expires_at TIMESTAMPTZ,
  last_error TEXT,
  dead_letter_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (firm_id, client_id, fy)
);

CREATE TABLE IF NOT EXISTS public.reconciliation_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id UUID NOT NULL,
  client_id UUID NOT NULL,
  fy TEXT NOT NULL,
  findings JSONB NOT NULL DEFAULT '[]'::jsonb,
  finding_count INTEGER NOT NULL DEFAULT 0 CHECK (finding_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (firm_id, client_id, fy)
);

CREATE OR REPLACE FUNCTION public.claim_reconciliation_job(
  p_firm_id UUID,
  p_client_id UUID,
  p_fy TEXT,
  p_worker_id TEXT,
  p_lease_seconds INTEGER DEFAULT 300
)
RETURNS public.reconciliation_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  existing_job public.reconciliation_jobs%ROWTYPE;
  claimed_job public.reconciliation_jobs%ROWTYPE;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 30 OR p_lease_seconds > 3600 THEN
    RAISE EXCEPTION 'The reconciliation lease duration is invalid.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.reconciliation_jobs (firm_id, client_id, fy, status)
  VALUES (p_firm_id, p_client_id, p_fy, 'queued')
  ON CONFLICT (firm_id, client_id, fy) DO NOTHING;

  SELECT * INTO existing_job
  FROM public.reconciliation_jobs
  WHERE firm_id = p_firm_id AND client_id = p_client_id AND fy = p_fy
  FOR UPDATE;

  IF NOT FOUND OR existing_job.retry_count >= existing_job.max_retries
    OR (existing_job.status NOT IN ('queued', 'failed', 'claimed'))
    OR (existing_job.status = 'claimed' AND existing_job.lock_expires_at >= now()) THEN
    RETURN NULL;
  END IF;

  UPDATE public.reconciliation_jobs
  SET status = 'claimed',
      worker_id = p_worker_id,
      locked_at = now(),
      lock_expires_at = now() + make_interval(secs => GREATEST(30, p_lease_seconds)),
      retry_count = CASE
        WHEN existing_job.status = 'claimed' THEN existing_job.retry_count + 1
        ELSE existing_job.retry_count
      END,
      attempt_id = attempt_id + 1,
      updated_at = now()
  WHERE id = existing_job.id
  RETURNING * INTO claimed_job;

  RETURN claimed_job;
END;
$$;

-- Ephemeral PDF password storage (encrypted in Vault; cleaned up by cleanup_expired_document_passwords)
CREATE TABLE IF NOT EXISTS public.document_password_secrets (
  document_id UUID PRIMARY KEY REFERENCES public.documents_metadata(id) ON DELETE CASCADE,
  firm_id UUID NOT NULL,
  vault_secret_id UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '1 hour'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Keep dead-letter expiry maintenance out of the hot claim RPC. The scheduler
-- runs this bounded sweep separately at a low frequency.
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

-- Claim the next available extraction job with lease + fencing token.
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

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_was_expired_lease := (claimed_job.status = 'claimed');
  v_next_retry_count := CASE WHEN v_was_expired_lease THEN claimed_job.retry_count + 1 ELSE claimed_job.retry_count END;

  UPDATE public.extraction_jobs
  SET
    status = 'claimed',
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

-- Complete an extraction job only if the worker's fencing token (attempt_id) matches.
CREATE OR REPLACE FUNCTION public.complete_extraction_job(
  p_job_id UUID,
  p_attempt_id BIGINT,
  p_status TEXT,
  p_artifact_storage_path TEXT DEFAULT NULL,
  p_artifact_sha256 TEXT DEFAULT NULL,
  p_error_message TEXT DEFAULT NULL
)
RETURNS public.extraction_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  existing_job public.extraction_jobs%ROWTYPE;
  updated_job public.extraction_jobs%ROWTYPE;
  v_next_retry_count INTEGER;
  v_final_status TEXT;
BEGIN
  IF p_status NOT IN ('completed', 'failed_retryable', 'dead_letter', 'awaiting_password') THEN
    RAISE EXCEPTION 'Invalid job completion status: %', p_status USING ERRCODE = '22023';
  END IF;

  SELECT * INTO existing_job
  FROM public.extraction_jobs
  WHERE id = p_job_id
    AND attempt_id = p_attempt_id
    AND status = 'claimed'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Stale or invalid job attempt_id for job %', p_job_id USING ERRCODE = '40001';
  END IF;

  v_next_retry_count := CASE
    WHEN p_status IN ('failed_retryable', 'dead_letter') THEN existing_job.retry_count + 1
    ELSE existing_job.retry_count
  END;

  v_final_status := CASE
    WHEN p_status = 'failed_retryable' AND v_next_retry_count >= existing_job.max_retries THEN 'dead_letter'
    ELSE p_status
  END;

  UPDATE public.extraction_jobs
  SET
    status = v_final_status,
    retry_count = v_next_retry_count,
    dead_letter_reason = CASE
      WHEN v_final_status = 'dead_letter' THEN p_error_message
      ELSE dead_letter_reason
    END,
    artifact_storage_path = COALESCE(p_artifact_storage_path, artifact_storage_path),
    artifact_sha256 = COALESCE(p_artifact_sha256, artifact_sha256),
    locked_at = NULL,
    lock_expires_at = NULL,
    updated_at = now()
  WHERE id = existing_job.id
  RETURNING * INTO updated_job;

  RETURN updated_job;
END;
$$;

-- Renew a live extraction lease while the worker is still processing.
CREATE OR REPLACE FUNCTION public.renew_extraction_job(
  p_job_id UUID,
  p_attempt_id BIGINT,
  p_lease_seconds INTEGER DEFAULT 300
)
RETURNS public.extraction_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  renewed_job public.extraction_jobs%ROWTYPE;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 30 OR p_lease_seconds > 3600 THEN
    RAISE EXCEPTION 'The extraction lease duration is invalid.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.extraction_jobs
  SET
    lock_expires_at = now() + make_interval(secs => GREATEST(30, p_lease_seconds)),
    updated_at = now()
  WHERE id = p_job_id
    AND attempt_id = p_attempt_id
    AND status = 'claimed'
  RETURNING * INTO renewed_job;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Stale or invalid job attempt_id for job %', p_job_id USING ERRCODE = '40001';
  END IF;

  RETURN renewed_job;
END;
$$;

-- Requeue a job paused in awaiting_password once the CA supplies the PDF password.
CREATE OR REPLACE FUNCTION public.requeue_password_extraction_job(
  p_firm_id UUID,
  p_document_id UUID
)
RETURNS SETOF public.extraction_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN QUERY
  UPDATE public.extraction_jobs
  SET
    status = 'queued',
    locked_at = NULL,
    lock_expires_at = NULL,
    updated_at = now()
  WHERE firm_id = p_firm_id
    AND document_id = p_document_id
    AND status = 'awaiting_password'
  RETURNING *;
END;
$$;

-- Allow a firm to manually retry only its own terminally failed job.
-- attempt_id is deliberately preserved; the next claim increments the fencing token.
CREATE OR REPLACE FUNCTION public.retry_dead_letter_extraction_job(
  p_job_id UUID,
  p_firm_id UUID
)
RETURNS SETOF public.extraction_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN QUERY
  UPDATE public.extraction_jobs
  SET
    status = 'queued',
    retry_count = 0,
    worker_id = NULL,
    locked_at = NULL,
    lock_expires_at = NULL,
    dead_letter_reason = NULL,
    updated_at = now()
  WHERE id = p_job_id
    AND firm_id = p_firm_id
    AND status = 'dead_letter'
  RETURNING *;
END;
$$;

-- Delete expired ephemeral PDF password rows and return their vault_secret_ids for Vault purge.
CREATE OR REPLACE FUNCTION public.cleanup_expired_document_passwords()
RETURNS TABLE(document_id UUID, vault_secret_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN QUERY
  DELETE FROM public.document_password_secrets
  WHERE expires_at <= now()
  RETURNING document_password_secrets.document_id, document_password_secrets.vault_secret_id;
END;
$$;

ALTER TABLE public.document_state_transitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.extraction_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reconciliation_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reconciliation_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_password_secrets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.document_state_transitions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.extraction_jobs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.reconciliation_jobs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.reconciliation_results FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.document_password_secrets FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.claim_extraction_job(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_extraction_job(TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.claim_reconciliation_job(UUID, UUID, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_reconciliation_job(UUID, UUID, TEXT, TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.complete_extraction_job(UUID, BIGINT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_extraction_job(UUID, BIGINT, TEXT, TEXT, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.renew_extraction_job(UUID, BIGINT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.renew_extraction_job(UUID, BIGINT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.requeue_password_extraction_job(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.requeue_password_extraction_job(UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.retry_dead_letter_extraction_job(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retry_dead_letter_extraction_job(UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.cleanup_expired_document_passwords() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_document_passwords() TO service_role;
