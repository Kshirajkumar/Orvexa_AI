-- Orvexa internal-table access hardening
-- Applied to the Orvexa Supabase project via the
-- harden_internal_tables_direct_client_access migration.
--
-- These tables are backend infrastructure. Keep RLS enabled and deny all direct
-- anon/authenticated access. Backend routines execute as their owner (postgres),
-- and approved server-side clients retain their existing service_role privileges.
--
-- This file is intentionally safe to re-run: each policy is replaced atomically
-- inside this transaction. Do not add authenticated/public data access here.

BEGIN;

ALTER TABLE public.account_deletion_nonces ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.account_deletion_nonces;
CREATE POLICY deny_direct_client_access
  ON public.account_deletion_nonces
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.document_password_secrets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.document_password_secrets;
CREATE POLICY deny_direct_client_access
  ON public.document_password_secrets
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.document_state_transitions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.document_state_transitions;
CREATE POLICY deny_direct_client_access
  ON public.document_state_transitions
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.extraction_field_aliases ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.extraction_field_aliases;
CREATE POLICY deny_direct_client_access
  ON public.extraction_field_aliases
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.extraction_jobs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.extraction_jobs;
CREATE POLICY deny_direct_client_access
  ON public.extraction_jobs
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.extraction_review_session_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.extraction_review_session_items;
CREATE POLICY deny_direct_client_access
  ON public.extraction_review_session_items
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.extraction_review_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.extraction_review_sessions;
CREATE POLICY deny_direct_client_access
  ON public.extraction_review_sessions
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.reconciliation_jobs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.reconciliation_jobs;
CREATE POLICY deny_direct_client_access
  ON public.reconciliation_jobs
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.reconciliation_results ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.reconciliation_results;
CREATE POLICY deny_direct_client_access
  ON public.reconciliation_results
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.reviewed_extraction_artifacts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.reviewed_extraction_artifacts;
CREATE POLICY deny_direct_client_access
  ON public.reviewed_extraction_artifacts
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.status_probe_daily_summary ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.status_probe_daily_summary;
CREATE POLICY deny_direct_client_access
  ON public.status_probe_daily_summary
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.status_probe_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.status_probe_logs;
CREATE POLICY deny_direct_client_access
  ON public.status_probe_logs
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.website_email_outbox ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.website_email_outbox;
CREATE POLICY deny_direct_client_access
  ON public.website_email_outbox
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.website_email_templates ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.website_email_templates;
CREATE POLICY deny_direct_client_access
  ON public.website_email_templates
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.website_email_verification_tokens ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.website_email_verification_tokens;
CREATE POLICY deny_direct_client_access
  ON public.website_email_verification_tokens
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.website_verified_emails ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deny_direct_client_access ON public.website_verified_emails;
CREATE POLICY deny_direct_client_access
  ON public.website_verified_emails
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

-- Remove legacy direct API grants found on these three tables.
-- Do not change service_role or postgres permissions.
REVOKE ALL PRIVILEGES ON TABLE
  public.account_deletion_nonces,
  public.status_probe_daily_summary,
  public.status_probe_logs
FROM anon, authenticated;

COMMIT;
