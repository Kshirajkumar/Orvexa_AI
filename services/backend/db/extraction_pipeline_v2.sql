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
  UNIQUE (firm_id, document_id, pipeline_version, stage, config_hash)
);

CREATE INDEX IF NOT EXISTS idx_extraction_jobs_claimable
  ON public.extraction_jobs (status, lock_expires_at, created_at)
  WHERE status IN ('queued', 'failed_retryable', 'claimed');

CREATE TABLE IF NOT EXISTS public.reconciliation_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id UUID NOT NULL,
  client_id UUID NOT NULL,
  fy TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'claimed', 'completed', 'failed')),
  attempt_id BIGINT NOT NULL DEFAULT 0,
  worker_id TEXT,
  locked_at TIMESTAMPTZ,
  lock_expires_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (firm_id, client_id, fy)
);

-- Ephemeral PDF password storage (encrypted in Vault; auto-expires after decrypt)
CREATE TABLE IF NOT EXISTS public.document_password_secrets (
  document_id UUID PRIMARY KEY REFERENCES public.documents_metadata(id) ON DELETE CASCADE,
  firm_id UUID NOT NULL,
  vault_secret_id UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '1 hour'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Claim the next available extraction job with lease + fencing token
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

  UPDATE public.extraction_jobs
  SET
    status = 'claimed',
    attempt_id = claimed_job.attempt_id + 1,
    worker_id = p_worker_id,
    locked_at = now(),
    lock_expires_at = now() + make_interval(secs => GREATEST(30, p_lease_seconds)),
    updated_at = now()
  WHERE id = claimed_job.id
  RETURNING * INTO claimed_job;

  RETURN claimed_job;
END;
$$;

-- Complete an extraction job only if the worker's fencing token (attempt_id) matches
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
  updated_job public.extraction_jobs%ROWTYPE;
BEGIN
  IF p_status NOT IN ('completed', 'failed_retryable', 'dead_letter', 'awaiting_password') THEN
    RAISE EXCEPTION 'Invalid job completion status: %', p_status USING ERRCODE = '22023';
  END IF;

  UPDATE public.extraction_jobs
  SET
    status = CASE
      WHEN p_status = 'failed_retryable' AND retry_count + 1 >= max_retries THEN 'dead_letter'
      ELSE p_status
    END,
    retry_count = CASE
      WHEN p_status IN ('failed_retryable', 'dead_letter') THEN retry_count + 1
      ELSE retry_count
    END,
    dead_letter_reason = CASE
      WHEN p_status = 'dead_letter' OR (p_status = 'failed_retryable' AND retry_count + 1 >= max_retries)
        THEN p_error_message
      ELSE dead_letter_reason
    END,
    artifact_storage_path = COALESCE(p_artifact_storage_path, artifact_storage_path),
    artifact_sha256 = COALESCE(p_artifact_sha256, artifact_sha256),
    locked_at = NULL,
    lock_expires_at = NULL,
    updated_at = now()
  WHERE id = p_job_id
    AND attempt_id = p_attempt_id
    AND status = 'claimed'
  RETURNING * INTO updated_job;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Stale or invalid job attempt_id for job %', p_job_id USING ERRCODE = '40001';
  END IF;

  RETURN updated_job;
END;
$$;

ALTER TABLE public.document_state_transitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.extraction_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reconciliation_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_password_secrets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.document_state_transitions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.extraction_jobs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.reconciliation_jobs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.document_password_secrets FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.claim_extraction_job(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_extraction_job(TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.complete_extraction_job(UUID, BIGINT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_extraction_job(UUID, BIGINT, TEXT, TEXT, TEXT, TEXT) TO service_role;
