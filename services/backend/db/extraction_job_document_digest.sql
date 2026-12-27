-- Distinguish extraction jobs by the exact document bytes, not just the document row.
-- Existing jobs remain intact; future content changes get a new immutable job record.
DO $$
DECLARE
  old_constraint_name TEXT;
BEGIN
  SELECT conname INTO old_constraint_name
  FROM pg_constraint
  WHERE conrelid = 'public.extraction_jobs'::regclass
    AND contype = 'u'
    AND pg_get_constraintdef(oid) = 'UNIQUE (firm_id, document_id, pipeline_version, stage, config_hash)';

  IF old_constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.extraction_jobs DROP CONSTRAINT %I', old_constraint_name);
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS extraction_jobs_document_digest_key
  ON public.extraction_jobs (
    firm_id,
    document_id,
    doc_sha256,
    pipeline_version,
    stage,
    config_hash
  );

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

REVOKE ALL ON FUNCTION public.retry_dead_letter_extraction_job(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retry_dead_letter_extraction_job(UUID, UUID) TO service_role;
