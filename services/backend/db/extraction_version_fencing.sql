-- Fence extraction-version writes against the currently leased queue attempt.
-- Apply after extraction_versioning_digest_fix.sql and extraction_pipeline_v2.sql.
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
ALTER TABLE public.documents_metadata
  ADD COLUMN IF NOT EXISTS extraction_cancel_requested_at timestamptz;

DROP FUNCTION IF EXISTS public.save_extraction_version(
  uuid, uuid, text, jsonb, numeric, numeric, text, integer, text, jsonb
);

CREATE OR REPLACE FUNCTION public.save_extraction_version(
  p_user_id uuid,
  p_document_id uuid,
  p_version_kind text,
  p_data jsonb,
  p_provider_score numeric,
  p_computed_score numeric,
  p_schema_version text,
  p_base_version integer DEFAULT NULL,
  p_note text DEFAULT NULL,
  p_changed_field_paths jsonb DEFAULT '[]'::jsonb,
  p_job_id uuid DEFAULT NULL,
  p_attempt_id bigint DEFAULT NULL
)
RETURNS public.extraction_versions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  document_row public.documents_metadata%ROWTYPE;
  version_row public.extraction_versions%ROWTYPE;
  queue_job public.extraction_jobs%ROWTYPE;
  next_version integer;
  previous_hash text;
  changed_count integer;
  expected_source_hash text;
BEGIN
  SELECT d.* INTO document_row
  FROM public.documents_metadata AS d
  JOIN public.clients AS c ON c.id = d.client_id
  WHERE d.id = p_document_id
    AND c.user_id = p_user_id
    AND d.deletion_requested_at IS NULL
    AND c.deletion_requested_at IS NULL
  FOR UPDATE OF d, c;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Document was not found in your workspace.' USING ERRCODE = 'P0002';
  END IF;
  IF document_row.extraction_cancel_requested_at IS NOT NULL THEN
    RAISE EXCEPTION 'Extraction was cancelled before its result could be saved.' USING ERRCODE = '57014';
  END IF;

  IF (p_job_id IS NULL) <> (p_attempt_id IS NULL) THEN
    RAISE EXCEPTION 'Both extraction job and attempt identifiers are required.' USING ERRCODE = '22023';
  END IF;
  IF p_job_id IS NOT NULL THEN
    SELECT * INTO queue_job
    FROM public.extraction_jobs
    WHERE id = p_job_id
      AND firm_id = p_user_id
      AND document_id = p_document_id
      AND attempt_id = p_attempt_id
      AND status = 'claimed'
      AND lock_expires_at > now()
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Extraction queue attempt is stale or its lease expired.' USING ERRCODE = '40001';
    END IF;

    expected_source_hash := COALESCE(
      document_row.file_sha256,
      encode(extensions.digest(convert_to('document:' || document_row.id::text, 'UTF8'), 'sha256'), 'hex')
    );
    IF queue_job.doc_sha256 <> expected_source_hash
      OR p_data->>'document_id' IS DISTINCT FROM p_document_id::text
      OR (p_data->>'sha256' IS NOT NULL AND p_data->>'sha256' <> expected_source_hash) THEN
      RAISE EXCEPTION 'Extraction result does not match the active attempt source document.' USING ERRCODE = '40001';
    END IF;
  END IF;

  SELECT COALESCE(MAX(version_number), 0) + 1 INTO next_version
  FROM public.extraction_versions WHERE document_id = p_document_id;
  IF p_base_version IS NOT NULL AND p_base_version <> next_version - 1 THEN
    RAISE EXCEPTION 'A newer extraction version already exists.' USING ERRCODE = '40001';
  END IF;
  SELECT content_sha256 INTO previous_hash FROM public.extraction_versions
  WHERE document_id = p_document_id ORDER BY version_number DESC LIMIT 1;
  changed_count := jsonb_array_length(COALESCE(p_changed_field_paths, '[]'::jsonb));

  INSERT INTO public.extraction_versions (
    document_id, client_id, version_number, version_kind, data,
    provider_score, computed_score, schema_version, changed_field_count,
    changed_field_paths, note, base_version, content_sha256, previous_sha256,
    extraction_run_id, source_data, created_by
  ) VALUES (
    p_document_id, document_row.client_id, next_version, p_version_kind, p_data,
    p_provider_score, p_computed_score, p_schema_version, changed_count,
    COALESCE(p_changed_field_paths, '[]'::jsonb), p_note, p_base_version,
    encode(extensions.digest(convert_to(p_data::text, 'UTF8'), 'sha256'), 'hex'),
    previous_hash, NULLIF(p_data->>'extraction_run_id', '')::uuid,
    p_data->'source_data', p_user_id
  ) RETURNING * INTO version_row;

  UPDATE public.documents_metadata
  SET confidence_score = p_computed_score,
      extracted_data = CASE WHEN p_job_id IS NOT NULL THEN p_data->'source_data' ELSE extracted_data END,
      category = CASE
        WHEN p_job_id IS NOT NULL AND p_data->>'document_type' IS NOT NULL THEN p_data->>'document_type'
        ELSE category
      END,
      extraction_status = CASE WHEN p_version_kind IN ('edit', 'restore') THEN 'needs_reapproval' ELSE 'ai_extracted' END,
      current_extraction_version = next_version,
      extraction_schema_version = p_schema_version,
      status = 'Extracted',
      updated_at = now()
  WHERE id = p_document_id AND client_id = document_row.client_id;

  INSERT INTO public.extraction_events (document_id, client_id, version_number, event, actor_type, actor_id, details)
  VALUES (p_document_id, document_row.client_id, next_version, p_version_kind || '_version_created', 'ca', p_user_id,
          jsonb_build_object('changed_field_count', changed_count, 'computed_score', p_computed_score));
  INSERT INTO public.document_file_activity (
    document_id, client_id, user_id, operation, file_name, version_number,
    changed_field_count, changed_field_paths, note, status
  ) VALUES (
    p_document_id, document_row.client_id, p_user_id, p_version_kind || '_version_created',
    document_row.file_name, next_version, changed_count, COALESCE(p_changed_field_paths, '[]'::jsonb), p_note, 'completed'
  );
  RETURN version_row;
END;
$$;

REVOKE ALL ON FUNCTION public.save_extraction_version(
  uuid, uuid, text, jsonb, numeric, numeric, text, integer, text, jsonb, uuid, bigint
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_extraction_version(
  uuid, uuid, text, jsonb, numeric, numeric, text, integer, text, jsonb, uuid, bigint
) TO service_role;

NOTIFY pgrst, 'reload schema';
