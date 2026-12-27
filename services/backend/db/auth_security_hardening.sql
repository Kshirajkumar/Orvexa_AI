-- Auth Security Hardening & Document Password Index
-- 1. Single-use nonces for account deletion challenges (prevents 5-minute replay)
CREATE TABLE IF NOT EXISTS public.account_deletion_nonces (
  nonce TEXT PRIMARY KEY,
  user_id UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_account_deletion_nonces_expires
  ON public.account_deletion_nonces (expires_at);

ALTER TABLE public.account_deletion_nonces ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.consume_account_deletion_nonce(
  p_nonce TEXT,
  p_user_id UUID,
  p_expires_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  inserted_nonce TEXT;
BEGIN
  DELETE FROM public.account_deletion_nonces WHERE expires_at <= now();

  INSERT INTO public.account_deletion_nonces (nonce, user_id, expires_at)
  VALUES (p_nonce, p_user_id, p_expires_at)
  ON CONFLICT (nonce) DO NOTHING
  RETURNING nonce INTO inserted_nonce;

  RETURN inserted_nonce IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_account_deletion_nonce(TEXT, UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_account_deletion_nonce(TEXT, UUID, TIMESTAMPTZ) TO service_role;

-- 2. Atomic email OTP attempt increment (prevents concurrent brute-force race)
CREATE OR REPLACE FUNCTION public.increment_email_otp_attempt(
  p_challenge_id UUID,
  p_max_attempts INTEGER DEFAULT 5
)
RETURNS TABLE (attempts INTEGER, locked BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN QUERY
  UPDATE public.auth_email_verification_challenges
  SET attempts = attempts + 1
  WHERE id = p_challenge_id
    AND attempts < p_max_attempts
    AND consumed_at IS NULL
  RETURNING auth_email_verification_challenges.attempts, (auth_email_verification_challenges.attempts >= p_max_attempts) AS locked;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_email_otp_attempt(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_email_otp_attempt(UUID, INTEGER) TO service_role;

-- 3. Missing expiration index on document_password_secrets
CREATE INDEX IF NOT EXISTS idx_doc_pw_secrets_expires
  ON public.document_password_secrets (expires_at);
