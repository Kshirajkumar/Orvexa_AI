-- Apply after document_lifecycle.sql, extraction_pipeline_v2.sql,
-- extraction_versioning.sql, and extraction_runs.sql.
-- Server-only writes prevent browser changes from bypassing the document lifecycle.
BEGIN;

DROP POLICY IF EXISTS documents_insert_own ON public.documents_metadata;
DROP POLICY IF EXISTS documents_delete_own ON public.documents_metadata;
DROP POLICY IF EXISTS "Users can create their own document metadata" ON public.documents_metadata;
DROP POLICY IF EXISTS "Users can delete their own document metadata" ON public.documents_metadata;
DROP POLICY IF EXISTS documents_update_own ON public.documents_metadata;
DROP POLICY IF EXISTS "Users can update their own document metadata" ON public.documents_metadata;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.documents_metadata FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.documents_metadata TO service_role;

ALTER TABLE public.ai_usage_log
  ADD COLUMN IF NOT EXISTS cost_source text NOT NULL DEFAULT 'unknown';
ALTER TABLE public.extraction_runs
  ADD COLUMN IF NOT EXISTS cost_source text NOT NULL DEFAULT 'unknown';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.ai_usage_log'::regclass
      AND conname = 'ai_usage_log_cost_source_check'
  ) THEN
    ALTER TABLE public.ai_usage_log
      ADD CONSTRAINT ai_usage_log_cost_source_check
      CHECK (cost_source IN ('configured_rate', 'unknown'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.extraction_runs'::regclass
      AND conname = 'extraction_runs_cost_source_check'
  ) THEN
    ALTER TABLE public.extraction_runs
      ADD CONSTRAINT extraction_runs_cost_source_check
      CHECK (cost_source IN ('configured_rate', 'unknown'));
  END IF;
END;
$$;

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

  UPDATE public.documents_metadata d
  SET extraction_status = 'processing',
      pipeline_state = 'EXTRACTING',
      updated_at = now()
  WHERE d.id = p_document_id
    AND d.deletion_requested_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.clients c
      WHERE c.id = d.client_id AND c.user_id = p_user_id
    )
    AND (
      d.extraction_status IS DISTINCT FROM 'processing'
      OR d.updated_at <= now() - make_interval(secs => p_stale_after_seconds)
    )
  RETURNING d.id INTO claimed_document_id;

  RETURN claimed_document_id IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_document_extraction(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_document_extraction(uuid, uuid, integer) TO service_role;

COMMIT;

-- Verification:
-- SELECT has_table_privilege('authenticated', 'public.documents_metadata', 'UPDATE');
-- SELECT has_function_privilege('authenticated', 'public.claim_document_extraction(uuid,uuid,integer)', 'EXECUTE');
-- SELECT has_function_privilege('service_role', 'public.claim_document_extraction(uuid,uuid,integer)', 'EXECUTE');
