-- Performance RPCs: eliminate N+1 queries and full-table JS aggregations

CREATE OR REPLACE FUNCTION public.get_telegram_client_previews(
  p_user_id UUID,
  p_limit INTEGER DEFAULT 200
)
RETURNS TABLE (
  client_id UUID,
  body TEXT,
  message_type TEXT,
  direction TEXT,
  created_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT
    c.id AS client_id,
    lm.body,
    lm.message_type,
    lm.direction,
    lm.created_at
  FROM public.clients c
  INNER JOIN LATERAL (
    SELECT m.body, m.message_type, m.direction, m.created_at
    FROM public.telegram_messages m
    WHERE m.client_id = c.id
      AND m.direction = 'inbound'
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 1
  ) lm ON TRUE
  WHERE c.user_id = p_user_id
    AND c.deletion_requested_at IS NULL
  ORDER BY lm.created_at DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500));
$$;

REVOKE ALL ON FUNCTION public.get_telegram_client_previews(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_telegram_client_previews(UUID, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.get_deadlines_summary(
  p_user_id UUID
)
RETURNS TABLE (
  total BIGINT,
  pending BIGINT,
  in_progress BIGINT,
  docs_received BIGINT,
  filed BIGINT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT
    COUNT(*) AS total,
    COUNT(*) FILTER (WHERE t.status = 'Pending') AS pending,
    COUNT(*) FILTER (WHERE t.status = 'In Progress') AS in_progress,
    COUNT(*) FILTER (WHERE t.status = 'Docs Received') AS docs_received,
    COUNT(*) FILTER (WHERE t.status = 'Filed') AS filed
  FROM public.compliance_tasks t
  INNER JOIN public.clients c ON c.id = t.client_id
  WHERE c.user_id = p_user_id
    AND c.deletion_requested_at IS NULL;
$$;

REVOKE ALL ON FUNCTION public.get_deadlines_summary(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_deadlines_summary(UUID) TO service_role;
