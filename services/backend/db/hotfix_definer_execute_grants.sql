-- Remove direct API-role execution from user-scoped functions.
-- Apply to the live database after confirming the signatures exist.
BEGIN;

REVOKE ALL ON FUNCTION public.get_telegram_client_previews(UUID, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_telegram_client_previews(UUID, INTEGER)
  TO service_role;

REVOKE ALL ON FUNCTION public.get_deadlines_summary(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_deadlines_summary(UUID)
  TO service_role;

REVOKE ALL ON FUNCTION public.increment_email_otp_attempt(UUID, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_email_otp_attempt(UUID, INTEGER)
  TO service_role;

REVOKE ALL ON FUNCTION public.consume_account_deletion_nonce(TEXT, UUID, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_account_deletion_nonce(TEXT, UUID, TIMESTAMPTZ)
  TO service_role;

COMMIT;
