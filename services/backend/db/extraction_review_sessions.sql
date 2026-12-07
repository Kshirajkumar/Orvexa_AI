-- Durable, single-client extraction/review queues.
CREATE TABLE IF NOT EXISTS public.extraction_review_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS extraction_review_sessions_one_active_per_user
  ON public.extraction_review_sessions (user_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS extraction_review_sessions_client_idx
  ON public.extraction_review_sessions (client_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.extraction_review_session_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.extraction_review_sessions(id) ON DELETE CASCADE,
  document_id uuid REFERENCES public.documents_metadata(id) ON DELETE SET NULL,
  queue_order integer NOT NULL CHECK (queue_order > 0),
  source_kind text NOT NULL CHECK (source_kind IN ('upload', 'cloud')),
  file_name text NOT NULL CHECK (length(btrim(file_name)) BETWEEN 1 AND 255),
  category text NOT NULL CHECK (
    category IN ('GST', 'IncomeTax', 'Form16', 'BankStatement', 'Notice', 'General', 'ITR1', 'ITR2')
  ),
  assessment_year text,
  status text NOT NULL DEFAULT 'queued' CHECK (
    status IN ('waiting_upload', 'queued', 'uploading', 'extracting', 'ready_for_review', 'approved', 'failed', 'cancelled')
  ),
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, queue_order)
);

CREATE INDEX IF NOT EXISTS extraction_review_session_items_order_idx
  ON public.extraction_review_session_items (session_id, queue_order);
CREATE INDEX IF NOT EXISTS extraction_review_session_items_document_idx
  ON public.extraction_review_session_items (document_id)
  WHERE document_id IS NOT NULL;

ALTER TABLE public.extraction_review_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.extraction_review_session_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.extraction_review_sessions, public.extraction_review_session_items FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.extraction_review_sessions, public.extraction_review_session_items TO service_role;

CREATE OR REPLACE FUNCTION public.start_extraction_review_session(
  p_user_id uuid,
  p_client_id uuid
)
RETURNS public.extraction_review_sessions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  client_exists boolean;
  session_row public.extraction_review_sessions%ROWTYPE;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM public.clients c WHERE c.id = p_client_id AND c.user_id = p_user_id
  ) INTO client_exists;
  IF NOT client_exists THEN
    RAISE EXCEPTION 'Client not found in your workspace.' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.extraction_review_sessions (user_id, client_id)
  VALUES (p_user_id, p_client_id)
  RETURNING * INTO session_row;
  RETURN session_row;
END;
$$;

CREATE OR REPLACE FUNCTION public.append_extraction_review_session_items(
  p_user_id uuid,
  p_session_id uuid,
  p_items jsonb
)
RETURNS SETOF public.extraction_review_session_items
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  session_row public.extraction_review_sessions%ROWTYPE;
  item_value jsonb;
  item_document_id uuid;
  next_order integer;
  inserted_row public.extraction_review_session_items%ROWTYPE;
BEGIN
  IF jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) < 1 OR jsonb_array_length(p_items) > 100 THEN
    RAISE EXCEPTION 'A session must contain between 1 and 100 documents.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO session_row FROM public.extraction_review_sessions
  WHERE id = p_session_id AND user_id = p_user_id AND status = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active review session not found.' USING ERRCODE = 'P0002';
  END IF;

  SELECT COALESCE(MAX(queue_order), 0) + 1 INTO next_order
  FROM public.extraction_review_session_items
  WHERE session_id = p_session_id;

  FOR item_value IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    item_document_id := NULLIF(item_value->>'documentId', '')::uuid;
    IF item_document_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.documents_metadata d
      WHERE d.id = item_document_id
        AND d.client_id = session_row.client_id
        AND d.source <> 'Telegram'
        AND d.deletion_requested_at IS NULL
    ) THEN
      RAISE EXCEPTION 'A selected document does not belong to this client or is unavailable.' USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO public.extraction_review_session_items (
      session_id, document_id, queue_order, source_kind, file_name, category, assessment_year, status
    ) VALUES (
      p_session_id,
      item_document_id,
      next_order,
      item_value->>'sourceKind',
      item_value->>'fileName',
      item_value->>'category',
      NULLIF(item_value->>'assessmentYear', ''),
      CASE WHEN item_document_id IS NULL THEN 'waiting_upload' ELSE 'queued' END
    ) RETURNING * INTO inserted_row;

    RETURN NEXT inserted_row;
    next_order := next_order + 1;
  END LOOP;

  UPDATE public.extraction_review_sessions
  SET updated_at = now()
  WHERE id = p_session_id;
  RETURN;
END;
$$;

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

  IF p_status NOT IN ('waiting_upload', 'queued', 'uploading', 'extracting', 'ready_for_review', 'approved', 'failed', 'cancelled') THEN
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
    OR (item_row.status = 'extracting' AND p_status IN ('ready_for_review', 'failed', 'cancelled'))
    OR (item_row.status = 'ready_for_review' AND p_status IN ('approved', 'cancelled'))
    OR (item_row.status = 'failed' AND p_status IN ('queued', 'cancelled'))
  ) THEN
    RAISE EXCEPTION 'Invalid review queue status transition.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.extraction_review_session_items
  SET status = p_status,
      document_id = COALESCE(document_id, p_document_id),
      error_message = CASE WHEN p_status = 'failed' THEN left(COALESCE(p_error_message, 'Extraction failed.'), 1000) ELSE NULL END,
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

  UPDATE public.extraction_review_session_items
  SET status = 'cancelled', error_message = NULL, updated_at = now()
  WHERE session_id = p_session_id
    AND status NOT IN ('approved', 'cancelled');

  UPDATE public.extraction_review_sessions
  SET status = 'cancelled', completed_at = now(), updated_at = now()
  WHERE id = p_session_id AND user_id = p_user_id AND status = 'active'
  RETURNING * INTO session_row;
  RETURN session_row;
END;
$$;

REVOKE ALL ON FUNCTION public.start_extraction_review_session(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.append_extraction_review_session_items(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.update_extraction_review_session_item(uuid, uuid, uuid, text, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cancel_extraction_review_session(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_extraction_review_session(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.append_extraction_review_session_items(uuid, uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.update_extraction_review_session_item(uuid, uuid, uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.cancel_extraction_review_session(uuid, uuid) TO service_role;
