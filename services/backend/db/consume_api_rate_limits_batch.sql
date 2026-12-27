-- Atomic batch rate-limit RPC so multi-window checks (e.g. minute + day)
-- run in a single database round-trip instead of sequential RPC calls.
CREATE OR REPLACE FUNCTION public.consume_api_rate_limits_batch(p_checks jsonb)
RETURNS TABLE(allowed boolean, remaining integer, retry_after_seconds integer, bucket_key text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_item jsonb;
  v_key text;
  v_limit integer;
  v_window integer;
  v_row record;
BEGIN
  IF p_checks IS NULL OR jsonb_typeof(p_checks) <> 'array' OR jsonb_array_length(p_checks) = 0 THEN
    RAISE EXCEPTION 'p_checks must be a non-empty JSON array';
  END IF;
  IF jsonb_array_length(p_checks) > 10 THEN
    RAISE EXCEPTION 'p_checks exceeds maximum batch size of 10';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_checks)
  LOOP
    v_key := v_item->>'bucket_key';
    v_limit := (v_item->>'limit')::integer;
    v_window := (v_item->>'window_seconds')::integer;

    SELECT * INTO v_row FROM public.consume_api_rate_limit(v_key, v_limit, v_window);
    RETURN QUERY SELECT v_row.allowed, v_row.remaining, v_row.retry_after_seconds, v_key;

    -- Short-circuit on first denied bucket without incrementing later windows unnecessarily.
    IF NOT v_row.allowed THEN
      RETURN;
    END IF;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public.consume_api_rate_limits_batch(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_api_rate_limits_batch(jsonb) TO service_role;
