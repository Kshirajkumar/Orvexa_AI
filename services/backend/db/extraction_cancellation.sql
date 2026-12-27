-- Server-side extraction cancellation. Apply after extraction_pipeline_v2.sql,
-- extraction_runtime_hardening.sql, extraction_review_sessions.sql, and
-- extraction_version_fencing.sql.

ALTER TABLE public.extraction_jobs
  DROP CONSTRAINT IF EXISTS extraction_jobs_status_check;
ALTER TABLE public.extraction_jobs
  ADD CONSTRAINT extraction_jobs_status_check CHECK (status IN (
    'queued', 'claimed', 'completed', 'failed_retryable', 'dead_letter',
    'awaiting_password', 'cancelled'
  ));

CREATE OR REPLACE FUNCTION public.cancel_document_extraction(
  p_user_id uuid,
  p_document_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_extraction_status text;
  v_pipeline_state text;
  client_owner uuid;
  active_job public.extraction_jobs%ROWTYPE;
BEGIN
  SELECT d.extraction_status, d.pipeline_state, c.user_id
  INTO v_extraction_status, v_pipeline_state, client_owner
  FROM public.documents_metadata AS d
  JOIN public.clients AS c ON c.id = d.client_id
  WHERE d.id = p_document_id
  FOR UPDATE OF d, c;
  IF NOT FOUND OR client_owner IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'Document not found.' USING ERRCODE = 'P0002';
  END IF;

  IF NOT COALESCE(v_extraction_status IN ('queued', 'processing'), false)
    AND v_pipeline_state IS DISTINCT FROM 'EXTRACTING' THEN
    RETURN jsonb_build_object('status', 'already_finished', 'cancelled', false);
  END IF;

  SELECT * INTO active_job
  FROM public.extraction_jobs
  WHERE document_id = p_document_id AND firm_id = p_user_id
    AND status IN ('queued', 'claimed', 'failed_retryable')
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;

  UPDATE public.documents_metadata
  SET extraction_cancel_requested_at = now(),
      extraction_status = 'cancelled',
      pipeline_state = 'FAILED_TERMINAL',
      extraction_error = 'Extraction cancelled by the user.',
      updated_at = now()
  WHERE id = p_document_id;

  IF FOUND AND active_job.id IS NOT NULL THEN
    UPDATE public.extraction_jobs
    SET status = 'cancelled',
        dead_letter_reason = NULL,
        locked_at = NULL,
        lock_expires_at = NULL,
        updated_at = now()
    WHERE id = active_job.id;
  END IF;

  RETURN jsonb_build_object(
    'status', CASE WHEN active_job.id IS NOT NULL THEN 'cancelled' ELSE 'cancellation_requested' END,
    'cancelled', true,
    'job_id', active_job.id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_document_extraction(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_document_extraction(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.cancel_extraction_review_session(
  p_user_id uuid,
  p_session_id uuid
)
RETURNS public.extraction_review_sessions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  session_row public.extraction_review_sessions%ROWTYPE;
BEGIN
  SELECT * INTO session_row
  FROM public.extraction_review_sessions
  WHERE id = p_session_id AND user_id = p_user_id AND status = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active review session not found.' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.documents_metadata AS d
  SET extraction_cancel_requested_at = now(),
      extraction_status = 'cancelled',
      pipeline_state = 'FAILED_TERMINAL',
      extraction_error = 'Extraction review session cancelled by the user.',
      updated_at = now()
  WHERE d.id IN (
    SELECT i.document_id FROM public.extraction_review_session_items AS i
    WHERE i.session_id = p_session_id AND i.document_id IS NOT NULL
      AND i.status IN ('queued', 'uploading', 'extracting')
  )
    AND d.extraction_status IN ('queued', 'processing');

  UPDATE public.extraction_jobs AS j
  SET status = 'cancelled', locked_at = NULL, lock_expires_at = NULL, updated_at = now()
  WHERE j.document_id IN (
    SELECT i.document_id FROM public.extraction_review_session_items AS i
    WHERE i.session_id = p_session_id AND i.document_id IS NOT NULL
  ) AND j.firm_id = p_user_id AND j.status IN ('queued', 'claimed', 'failed_retryable');

  UPDATE public.extraction_review_session_items
  SET status = 'cancelled', error_message = NULL, updated_at = now()
  WHERE session_id = p_session_id AND status NOT IN ('approved', 'cancelled');

  UPDATE public.extraction_review_sessions
  SET status = 'cancelled', completed_at = now(), updated_at = now()
  WHERE id = p_session_id AND user_id = p_user_id AND status = 'active'
  RETURNING * INTO session_row;
  RETURN session_row;
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_extraction_review_session(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_extraction_review_session(uuid, uuid) TO service_role;

-- The active attempt may finish local work, but completion cannot resurrect a
-- job cancelled by the user and extraction_version_fencing rejects its writes.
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
  WHERE id = p_job_id AND attempt_id = p_attempt_id
    AND status IN ('claimed', 'cancelled')
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Stale or invalid job attempt_id for job %', p_job_id USING ERRCODE = '40001';
  END IF;
  IF existing_job.status = 'cancelled' THEN
    RETURN existing_job;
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
  SET status = v_final_status,
      retry_count = v_next_retry_count,
      dead_letter_reason = CASE WHEN v_final_status = 'dead_letter' THEN p_error_message ELSE dead_letter_reason END,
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

REVOKE ALL ON FUNCTION public.complete_extraction_job(UUID, BIGINT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_extraction_job(UUID, BIGINT, TEXT, TEXT, TEXT, TEXT) TO service_role;

-- A deliberate retry starts with a clean cancellation marker.
CREATE OR REPLACE FUNCTION public.claim_document_extraction(
  p_user_id uuid,
  p_document_id uuid,
  p_stale_after_seconds integer DEFAULT 300
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  claimed_document_id uuid;
BEGIN
  IF p_stale_after_seconds IS NULL OR p_stale_after_seconds < 120 OR p_stale_after_seconds > 3600 THEN
    RAISE EXCEPTION 'The extraction lease duration is invalid.' USING ERRCODE = '22023';
  END IF;
  UPDATE public.documents_metadata AS d
  SET extraction_status = 'processing',
      extraction_cancel_requested_at = NULL,
      extraction_error = NULL,
      pipeline_state = 'EXTRACTING',
      updated_at = now()
  WHERE d.id = p_document_id AND d.deletion_requested_at IS NULL
    AND EXISTS (SELECT 1 FROM public.clients c WHERE c.id = d.client_id AND c.user_id = p_user_id)
    AND (d.extraction_status IS DISTINCT FROM 'processing'
      OR d.updated_at <= now() - make_interval(secs => p_stale_after_seconds))
  RETURNING d.id INTO claimed_document_id;
  RETURN claimed_document_id IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_document_extraction(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_document_extraction(uuid, uuid, integer) TO service_role;

NOTIFY pgrst, 'reload schema';
