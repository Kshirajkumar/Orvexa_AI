-- Preserve deterministic worker/security errors for operational review.
-- Idempotent so it is safe to apply to existing deployments.
ALTER TABLE public.documents_metadata
  ADD COLUMN IF NOT EXISTS extraction_error TEXT;
