BEGIN;

CREATE OR REPLACE FUNCTION public.get_telegram_unread_counts(p_user_id UUID)
RETURNS TABLE (client_id UUID, unread_count BIGINT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT message.client_id, COUNT(*) AS unread_count
  FROM public.telegram_messages AS message
  INNER JOIN public.clients AS client
    ON client.id = message.client_id
   AND client.user_id = p_user_id
  WHERE message.direction = 'inbound'
    AND message.is_read = false
    AND client.deletion_requested_at IS NULL
  GROUP BY message.client_id;
$$;

REVOKE ALL ON FUNCTION public.get_telegram_unread_counts(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_telegram_unread_counts(UUID) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
