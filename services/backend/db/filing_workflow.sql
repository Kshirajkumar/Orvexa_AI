-- AY-specific filing workflow metadata and canonical approved data.
-- Apply after schema.sql, document lifecycle and extraction versioning migrations.
-- Apply filing_workflow_seed.sql immediately afterward to populate the official field registry.

BEGIN;

CREATE TABLE IF NOT EXISTS public.filing_form_definitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  form_code TEXT NOT NULL,
  assessment_year TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  source_url TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (form_code, assessment_year, schema_version)
);

CREATE TABLE IF NOT EXISTS public.filing_field_definitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  form_definition_id UUID NOT NULL REFERENCES public.filing_form_definitions(id) ON DELETE CASCADE,
  field_key TEXT NOT NULL,
  canonical_key TEXT NOT NULL,
  field_type TEXT NOT NULL CHECK (field_type IN ('string', 'integer', 'number', 'boolean', 'object', 'array', 'any')),
  required BOOLEAN NOT NULL DEFAULT FALSE,
  applicability JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (form_definition_id, field_key)
);

ALTER TABLE public.filing_field_definitions DROP CONSTRAINT IF EXISTS filing_field_definitions_field_type_check;
ALTER TABLE public.filing_field_definitions ADD CONSTRAINT filing_field_definitions_field_type_check
  CHECK (field_type IN ('string', 'integer', 'number', 'boolean', 'object', 'array', 'any'));

CREATE TABLE IF NOT EXISTS public.filing_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  form_code TEXT NOT NULL CHECK (form_code IN ('ITR1', 'ITR2')),
  assessment_year TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'collecting' CHECK (status IN ('collecting', 'extracting', 'needs_review', 'approved', 'rejected')),
  current_version INTEGER,
  approved_version INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (client_id, form_code, assessment_year)
);

CREATE TABLE IF NOT EXISTS public.filing_case_documents (
  filing_case_id UUID NOT NULL REFERENCES public.filing_cases(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES public.documents_metadata(id) ON DELETE CASCADE,
  purpose_code TEXT NOT NULL,
  required BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (filing_case_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.filing_data_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  filing_case_id UUID NOT NULL REFERENCES public.filing_cases(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  canonical_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  form_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_document_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  schema_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'rejected')),
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  approved_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  approved_at TIMESTAMPTZ,
  rejected_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  rejected_at TIMESTAMPTZ,
  rejection_reason TEXT,
  content_sha256 TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (filing_case_id, version_number),
  UNIQUE (filing_case_id, content_sha256)
);

ALTER TABLE public.documents_metadata
  ADD COLUMN IF NOT EXISTS upload_purpose_code TEXT,
  ADD COLUMN IF NOT EXISTS upload_purpose_text TEXT,
  ADD COLUMN IF NOT EXISTS classification_status TEXT NOT NULL DEFAULT 'labelled';

ALTER TABLE public.filing_data_versions
  ADD COLUMN IF NOT EXISTS rejected_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT;

ALTER TABLE public.documents_metadata DROP CONSTRAINT IF EXISTS documents_metadata_category_check;
ALTER TABLE public.documents_metadata ADD CONSTRAINT documents_metadata_category_check
  CHECK (category IN ('GST', 'IncomeTax', 'ITR1', 'ITR2', 'Form16', 'BankStatement', 'Notice', 'TDS', 'Audit', 'General', 'Extracted', 'Generated'));

CREATE INDEX IF NOT EXISTS filing_cases_client_year_idx
  ON public.filing_cases(client_id, assessment_year, updated_at DESC);
CREATE INDEX IF NOT EXISTS filing_case_documents_document_idx
  ON public.filing_case_documents(document_id);
CREATE INDEX IF NOT EXISTS filing_data_versions_case_idx
  ON public.filing_data_versions(filing_case_id, version_number DESC);

-- Keep version numbering, source-document checks, and case status changes in one transaction.
CREATE OR REPLACE FUNCTION public.save_filing_data_version(
  p_user_id UUID,
  p_case_id UUID,
  p_canonical_data JSONB,
  p_form_data JSONB,
  p_source_document_ids JSONB,
  p_schema_version TEXT,
  p_content_sha256 TEXT
)
RETURNS public.filing_data_versions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  case_row public.filing_cases%ROWTYPE;
  version_row public.filing_data_versions%ROWTYPE;
  next_version INTEGER;
  requested_count INTEGER;
  linked_count INTEGER;
BEGIN
  IF jsonb_typeof(COALESCE(p_source_document_ids, '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'Source document IDs must be an array.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO case_row
  FROM public.filing_cases
  WHERE id = p_case_id AND user_id = p_user_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Filing case was not found.' USING ERRCODE = 'P0002';
  END IF;

  SELECT COUNT(*) INTO requested_count
  FROM jsonb_array_elements_text(p_source_document_ids);
  SELECT COUNT(*) INTO linked_count
  FROM public.filing_case_documents fcd
  WHERE fcd.filing_case_id = p_case_id
    AND fcd.document_id IN (
      SELECT value::uuid FROM jsonb_array_elements_text(p_source_document_ids)
    );
  IF requested_count <> linked_count THEN
    RAISE EXCEPTION 'Every source document must be linked to this filing case first.' USING ERRCODE = '22023';
  END IF;

  next_version := COALESCE(case_row.current_version, 0) + 1;
  INSERT INTO public.filing_data_versions (
    filing_case_id, version_number, canonical_data, form_data,
    source_document_ids, schema_version, status, created_by, content_sha256
  ) VALUES (
    p_case_id, next_version, COALESCE(p_canonical_data, '{}'::jsonb),
    COALESCE(p_form_data, '{}'::jsonb), COALESCE(p_source_document_ids, '[]'::jsonb),
    p_schema_version, 'draft', p_user_id, p_content_sha256
  ) RETURNING * INTO version_row;

  UPDATE public.filing_cases
  SET current_version = next_version, status = 'needs_review', updated_at = now()
  WHERE id = p_case_id;
  RETURN version_row;
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_filing_data_version(
  p_user_id UUID,
  p_case_id UUID,
  p_version_number INTEGER
)
RETURNS public.filing_data_versions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  case_row public.filing_cases%ROWTYPE;
  version_row public.filing_data_versions%ROWTYPE;
BEGIN
  SELECT * INTO case_row
  FROM public.filing_cases
  WHERE id = p_case_id AND user_id = p_user_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Filing case was not found.' USING ERRCODE = 'P0002';
  END IF;
  IF case_row.current_version IS DISTINCT FROM p_version_number THEN
    RAISE EXCEPTION 'A newer filing data version exists.' USING ERRCODE = '40001';
  END IF;

  UPDATE public.filing_data_versions
  SET status = 'approved', approved_by = p_user_id, approved_at = now()
  WHERE filing_case_id = p_case_id
    AND version_number = p_version_number
    AND status = 'draft'
  RETURNING * INTO version_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This filing version is no longer available for approval.' USING ERRCODE = '40001';
  END IF;

  UPDATE public.filing_cases
  SET approved_version = p_version_number, status = 'approved', updated_at = now()
  WHERE id = p_case_id;
  RETURN version_row;
END;
$$;

REVOKE ALL ON FUNCTION public.save_filing_data_version(UUID, UUID, JSONB, JSONB, JSONB, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_filing_data_version(UUID, UUID, JSONB, JSONB, JSONB, TEXT, TEXT) TO service_role;
REVOKE ALL ON FUNCTION public.approve_filing_data_version(UUID, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_filing_data_version(UUID, UUID, INTEGER) TO service_role;

ALTER TABLE public.filing_form_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.filing_field_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.filing_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.filing_case_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.filing_data_versions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.filing_form_definitions, public.filing_field_definitions,
  public.filing_cases, public.filing_case_documents, public.filing_data_versions
  FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.filing_form_definitions,
  public.filing_field_definitions, public.filing_cases, public.filing_case_documents,
  public.filing_data_versions TO service_role;

COMMIT;
