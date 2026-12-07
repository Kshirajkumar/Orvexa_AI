-- Apply after extraction_review_sessions.sql.
BEGIN;

DO $$
DECLARE
  status_constraint text;
BEGIN
  FOR status_constraint IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.extraction_review_session_items'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%status%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.extraction_review_session_items DROP CONSTRAINT %I',
      status_constraint
    );
  END LOOP;
END;
$$;

ALTER TABLE public.extraction_review_session_items
  ADD CONSTRAINT extraction_review_session_items_status_check
  CHECK (status IN (
    'waiting_upload', 'queued', 'uploading', 'extracting', 'awaiting_password',
    'ready_for_review', 'approved', 'failed', 'cancelled'
  ));

CREATE OR REPLACE FUNCTION public.update_extraction_review_session_item(
  p_user_id uuid,
  p_session_id uuid,
  p_item_id uuid,
  p_status text,
  p_document_id uuid DEFAULT NULL,
  p_error_message text DEFAULT NULL
)
RETURNS public.extraction_review_session_items
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  session_row public.extraction_review_sessions%ROWTYPE;
  item_row public.extraction_review_session_items%ROWTYPE;
BEGIN
  SELECT s.* INTO session_row
  FROM public.extraction_review_sessions s
  WHERE s.id = p_session_id AND s.user_id = p_user_id AND s.status = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active review session not found.' USING ERRCODE = 'P0002';
  END IF;

  SELECT i.* INTO item_row
  FROM public.extraction_review_session_items i
  WHERE i.id = p_item_id AND i.session_id = p_session_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Review queue item not found.' USING ERRCODE = 'P0002';
  END IF;

  IF p_status IS NULL OR p_status NOT IN (
    'waiting_upload', 'queued', 'uploading', 'extracting', 'awaiting_password',
    'ready_for_review', 'approved', 'failed', 'cancelled'
  ) THEN
    RAISE EXCEPTION 'Review queue status is invalid.' USING ERRCODE = '22023';
  END IF;
  IF p_document_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.documents_metadata d
    WHERE d.id = p_document_id
      AND d.client_id = session_row.client_id
      AND d.source <> 'Telegram'
      AND d.deletion_requested_at IS NULL
  ) THEN
    RAISE EXCEPTION 'The uploaded document does not belong to this review session.' USING ERRCODE = 'P0002';
  END IF;
  IF item_row.document_id IS NOT NULL AND p_document_id IS NOT NULL AND item_row.document_id <> p_document_id THEN
    RAISE EXCEPTION 'A queue item cannot be rebound to a different source document.' USING ERRCODE = '22023';
  END IF;
  IF NOT (
    item_row.status = p_status
    OR (item_row.status = 'waiting_upload' AND p_status IN ('uploading', 'cancelled', 'failed'))
    OR (item_row.status = 'uploading' AND p_status IN ('queued', 'cancelled', 'failed'))
    OR (item_row.status = 'queued' AND p_status IN ('extracting', 'cancelled', 'failed'))
    OR (item_row.status = 'extracting' AND p_status IN ('ready_for_review', 'awaiting_password', 'failed', 'cancelled'))
    OR (item_row.status = 'awaiting_password' AND p_status IN ('queued', 'cancelled'))
    OR (item_row.status = 'ready_for_review' AND p_status IN ('approved', 'cancelled'))
    OR (item_row.status = 'failed' AND p_status IN ('queued', 'cancelled'))
  ) THEN
    RAISE EXCEPTION 'Invalid review queue status transition.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.extraction_review_session_items
  SET status = p_status,
      document_id = COALESCE(document_id, p_document_id),
      error_message = CASE
        WHEN p_status IN ('failed', 'awaiting_password') THEN left(COALESCE(p_error_message, 'Extraction failed.'), 1000)
        ELSE NULL
      END,
      updated_at = now()
  WHERE id = p_item_id
  RETURNING * INTO item_row;

  UPDATE public.extraction_review_sessions
  SET updated_at = now()
  WHERE id = p_session_id;

  IF NOT EXISTS (
    SELECT 1 FROM public.extraction_review_session_items i
    WHERE i.session_id = p_session_id AND i.status NOT IN ('approved', 'cancelled')
  ) THEN
    UPDATE public.extraction_review_sessions
    SET status = 'completed', completed_at = now(), updated_at = now()
    WHERE id = p_session_id;
  END IF;
  RETURN item_row;
END;
$$;

REVOKE ALL ON FUNCTION public.update_extraction_review_session_item(uuid, uuid, uuid, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_extraction_review_session_item(uuid, uuid, uuid, text, uuid, text) TO service_role;

COMMIT;

-- Verification:
-- SELECT pg_get_constraintdef(oid) FROM pg_constraint
-- WHERE conrelid = 'public.extraction_review_session_items'::regclass AND conname = 'extraction_review_session_items_status_check';
