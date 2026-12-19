-- Atomically persist the extraction job and its document queue state.
-- Apply after document_lifecycle.sql, extraction_pipeline_v2.sql, and
-- extraction_job_document_digest.sql.

CREATE OR REPLACE FUNCTION public.enqueue_extraction_job(
  p_firm_id UUID,
  p_document_id UUID,
  p_category TEXT,
  p_assessment_year TEXT,
  p_doc_sha256 TEXT,
  p_pipeline_version TEXT,
  p_stage TEXT,
  p_config_hash TEXT
)
RETURNS public.extraction_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_client_id UUID;
  v_assessment_year TEXT;
  v_file_sha256 TEXT;
  v_doc_deletion_requested_at TIMESTAMPTZ;
  client_owner UUID;
  client_deletion_requested_at TIMESTAMPTZ;
  queued_job public.extraction_jobs%ROWTYPE;
BEGIN
  SELECT d.client_id, d.assessment_year, d.file_sha256, d.deletion_requested_at, c.user_id, c.deletion_requested_at
  INTO v_client_id, v_assessment_year, v_file_sha256, v_doc_deletion_requested_at, client_owner, client_deletion_requested_at
  FROM public.documents_metadata AS d
  JOIN public.clients AS c ON c.id = d.client_id
  WHERE d.id = p_document_id
  FOR UPDATE OF d, c;

  IF NOT FOUND OR client_owner IS DISTINCT FROM p_firm_id THEN
    RAISE EXCEPTION 'Extraction document not found or not owned by caller.'
      USING ERRCODE = 'P0002';
  END IF;
  IF v_doc_deletion_requested_at IS NOT NULL OR client_deletion_requested_at IS NOT NULL THEN
    RAISE EXCEPTION 'Extraction cannot be queued while the document or client is being deleted.'
      USING ERRCODE = '55000';
  END IF;
  IF p_doc_sha256 IS NULL OR p_doc_sha256 = ''
    OR (v_file_sha256 IS NOT NULL AND v_file_sha256 <> p_doc_sha256) THEN
    RAISE EXCEPTION 'Extraction source checksum does not match the current document.'
      USING ERRCODE = '22023';
  END IF;
  IF p_stage NOT IN ('INTAKE', 'CLASSIFY', 'EXTRACT', 'VALIDATE') THEN
    RAISE EXCEPTION 'Invalid extraction stage.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.extraction_jobs (
    firm_id, client_id, document_id, assessment_year, doc_sha256,
    pipeline_version, stage, config_hash, status
  ) VALUES (
    p_firm_id, v_client_id, p_document_id,
    COALESCE(p_assessment_year, v_assessment_year), p_doc_sha256,
    p_pipeline_version, p_stage, p_config_hash, 'queued'
  )
  ON CONFLICT DO NOTHING
  RETURNING * INTO queued_job;

  IF NOT FOUND THEN
    SELECT * INTO queued_job
    FROM public.extraction_jobs
    WHERE firm_id = p_firm_id
      AND document_id = p_document_id
      AND doc_sha256 = p_doc_sha256
      AND pipeline_version = p_pipeline_version
      AND stage = p_stage
      AND config_hash = p_config_hash
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Conflicting extraction job could not be resolved.'
        USING ERRCODE = '23505';
    END IF;
  END IF;

  UPDATE public.documents_metadata
  SET category = p_category,
      extraction_status = CASE WHEN queued_job.status = 'queued' THEN 'queued' ELSE extraction_status END,
      extraction_error = NULL,
      updated_at = now()
  WHERE id = p_document_id;

  RETURN queued_job;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_extraction_job(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_extraction_job(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)
  TO service_role;

NOTIFY pgrst, 'reload schema';
