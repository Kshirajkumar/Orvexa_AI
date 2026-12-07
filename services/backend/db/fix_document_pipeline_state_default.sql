-- Apply after document_lifecycle.sql and extraction_pipeline_v2.sql.
-- jsonb_populate_record sets omitted columns to NULL, bypassing table defaults
-- when create_document_metadata_if_client_active inserts the full row.
BEGIN;

CREATE OR REPLACE FUNCTION public.create_document_metadata_if_client_active(
  p_user_id uuid,
  p_reservation_id uuid,
  p_document jsonb
)
RETURNS public.documents_metadata
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  document_row public.documents_metadata%ROWTYPE;
  saved_document public.documents_metadata%ROWTYPE;
BEGIN
  document_row := jsonb_populate_record(NULL::public.documents_metadata, p_document);
  document_row.pipeline_state := COALESCE(document_row.pipeline_state, 'RECEIVED');
  document_row.updated_at := COALESCE(document_row.updated_at, now());

  PERFORM 1
  FROM public.clients c
  JOIN public.document_upload_reservations r
    ON r.client_id = c.id
   AND r.document_id = document_row.id
   AND r.owner_user_id = p_user_id
   AND r.id = p_reservation_id
  WHERE c.id = document_row.client_id
    AND c.user_id = p_user_id
    AND c.deletion_requested_at IS NULL
    AND r.expires_at > now()
  FOR UPDATE OF c, r;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Upload reservation or active client was not found.' USING ERRCODE = 'P0002';
  END IF;

  IF document_row.storage_bucket IS NOT NULL AND (
    document_row.storage_object_path NOT LIKE p_user_id::text || '/' || document_row.client_id::text || '/%'
    OR position('/' || document_row.id::text || '_' IN document_row.storage_object_path) = 0
  ) THEN
    RAISE EXCEPTION 'Document object path is outside the expected client namespace.';
  END IF;

  INSERT INTO public.documents_metadata
  SELECT (document_row).*
  RETURNING * INTO saved_document;

  IF saved_document.storage_bucket IS NOT NULL AND saved_document.storage_object_path IS NOT NULL THEN
    INSERT INTO public.document_versions (
      document_id, version_number, storage_bucket, storage_object_path,
      file_name, file_type, file_size_kb, file_sha256, mime_type, created_by, created_at
    )
    VALUES (
      saved_document.id, 1, saved_document.storage_bucket, saved_document.storage_object_path,
      saved_document.file_name, saved_document.file_type, saved_document.file_size_kb,
      saved_document.file_sha256, saved_document.mime_type,
      (SELECT r.created_by FROM public.document_upload_reservations r WHERE r.id = p_reservation_id),
      saved_document.created_at
    );
  END IF;

  DELETE FROM public.document_upload_reservations WHERE id = p_reservation_id;
  RETURN saved_document;
END;
$$;

COMMIT;

NOTIFY pgrst, 'reload schema';
