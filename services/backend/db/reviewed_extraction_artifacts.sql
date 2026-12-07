-- Immutable common JSON snapshots for every human-approved extraction category.
CREATE TABLE IF NOT EXISTS public.reviewed_extraction_artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  source_document_id uuid NOT NULL REFERENCES public.documents_metadata(id) ON DELETE CASCADE,
  extraction_version_number integer NOT NULL CHECK (extraction_version_number > 0),
  artifact_document_id uuid NOT NULL UNIQUE,
  category text NOT NULL CHECK (
    category IN ('GST', 'IncomeTax', 'Form16', 'BankStatement', 'Notice', 'General', 'ITR1', 'ITR2')
  ),
  reviewed_data jsonb NOT NULL CHECK (jsonb_typeof(reviewed_data) = 'object'),
  content_sha256 text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed')),
  reviewed_by text NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (source_document_id, extraction_version_number)
);

CREATE INDEX IF NOT EXISTS reviewed_extraction_artifacts_client_idx
  ON public.reviewed_extraction_artifacts (client_id, reviewed_at DESC);
CREATE INDEX IF NOT EXISTS reviewed_extraction_artifacts_user_idx
  ON public.reviewed_extraction_artifacts (user_id, reviewed_at DESC);

ALTER TABLE public.reviewed_extraction_artifacts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reviewed_extraction_artifacts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.reviewed_extraction_artifacts TO service_role;

CREATE OR REPLACE FUNCTION public.begin_reviewed_extraction_artifact(
  p_user_id uuid,
  p_document_id uuid,
  p_version_number integer,
  p_category text,
  p_reviewed_data jsonb,
  p_reviewed_by text
)
RETURNS public.reviewed_extraction_artifacts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  document_row public.documents_metadata%ROWTYPE;
  artifact_row public.reviewed_extraction_artifacts%ROWTYPE;
BEGIN
  IF p_version_number IS NULL OR p_version_number < 1 OR jsonb_typeof(p_reviewed_data) <> 'object' THEN
    RAISE EXCEPTION 'Reviewed extraction metadata is invalid.' USING ERRCODE = '22023';
  END IF;

  SELECT d.* INTO document_row
  FROM public.documents_metadata d
  JOIN public.clients c ON c.id = d.client_id
  WHERE d.id = p_document_id
    AND c.user_id = p_user_id
    AND d.category = p_category
    AND d.status = 'Verified'
    AND d.deletion_requested_at IS NULL
    AND c.deletion_requested_at IS NULL
    AND d.source <> 'Telegram'
  FOR UPDATE OF d, c;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The approved source document was not found.' USING ERRCODE = 'P0002';
  END IF;

  IF document_row.extracted_data IS DISTINCT FROM p_reviewed_data THEN
    RAISE EXCEPTION 'Reviewed data does not match the approved source document.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.reviewed_extraction_artifacts (
    user_id, client_id, source_document_id, extraction_version_number,
    artifact_document_id, category, reviewed_data, reviewed_by
  ) VALUES (
    p_user_id, document_row.client_id, document_row.id, p_version_number,
    gen_random_uuid(), p_category, p_reviewed_data,
    COALESCE(NULLIF(left(btrim(p_reviewed_by), 255), ''), p_user_id::text)
  )
  ON CONFLICT (source_document_id, extraction_version_number) DO NOTHING;

  SELECT * INTO artifact_row
  FROM public.reviewed_extraction_artifacts
  WHERE source_document_id = p_document_id
    AND extraction_version_number = p_version_number
  FOR UPDATE;
  IF artifact_row.reviewed_data IS DISTINCT FROM p_reviewed_data THEN
    RAISE EXCEPTION 'This extraction version already has a different immutable reviewed snapshot.' USING ERRCODE = '22023';
  END IF;
  RETURN artifact_row;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_reviewed_extraction_artifact(
  p_user_id uuid,
  p_artifact_id uuid,
  p_content_sha256 text
)
RETURNS public.reviewed_extraction_artifacts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  artifact_row public.reviewed_extraction_artifacts%ROWTYPE;
  artifact_document public.documents_metadata%ROWTYPE;
BEGIN
  SELECT * INTO artifact_row
  FROM public.reviewed_extraction_artifacts
  WHERE id = p_artifact_id AND user_id = p_user_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reviewed extraction artifact reservation was not found.' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO artifact_document
  FROM public.documents_metadata
  WHERE id = artifact_row.artifact_document_id
    AND client_id = artifact_row.client_id
    AND category = 'Extracted'
    AND status = 'Verified'
    AND file_sha256 = p_content_sha256
    AND deletion_requested_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The private reviewed JSON file is not registered or does not match its checksum.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.reviewed_extraction_artifacts
  SET status = 'completed',
      content_sha256 = p_content_sha256,
      completed_at = COALESCE(completed_at, now())
  WHERE id = p_artifact_id
  RETURNING * INTO artifact_row;
  RETURN artifact_row;
END;
$$;

REVOKE ALL ON FUNCTION public.begin_reviewed_extraction_artifact(uuid, uuid, integer, text, jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_reviewed_extraction_artifact(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_reviewed_extraction_artifact(uuid, uuid, integer, text, jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_reviewed_extraction_artifact(uuid, uuid, text) TO service_role;
