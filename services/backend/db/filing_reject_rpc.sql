-- Atomic filing case rejection RPC (ITR-09)
-- Mirrors approve_filing_data_version security and concurrency guarantees.

CREATE OR REPLACE FUNCTION public.reject_filing_case(
  p_user_id UUID,
  p_case_id UUID,
  p_version_number INTEGER,
  p_reason TEXT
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
  SET
    status = 'rejected',
    rejected_by = p_user_id,
    rejected_at = now(),
    rejection_reason = p_reason
  WHERE filing_case_id = p_case_id
    AND version_number = p_version_number
    AND status = 'draft'
  RETURNING * INTO version_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This filing version is no longer available for rejection.' USING ERRCODE = '40001';
  END IF;

  UPDATE public.filing_cases
  SET status = 'rejected', updated_at = now()
  WHERE id = p_case_id;

  RETURN version_row;
END;
$$;

REVOKE ALL ON FUNCTION public.reject_filing_case(UUID, UUID, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reject_filing_case(UUID, UUID, INTEGER, TEXT) TO service_role;
