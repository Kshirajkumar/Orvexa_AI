-- Orvexa Supabase advisor remediation
--
-- Run this script in the Orvexa project's Supabase SQL Editor after taking a
-- schema backup. It is idempotent and keeps the Express backend's service_role
-- access intact. It does not delete application data.
--
-- Intentionally not automated here:
--   * Auth leaked-password protection is an Auth dashboard setting, not SQL.
--   * Unused-index findings require workload evidence; dropping them blindly
--     can regress production queries. Use the review queries at the end.
--   * The public waitlist RPC is intentionally SECURITY DEFINER because the
--     website must accept anonymous submissions while the table is private.

BEGIN;

-- 1. Remove the mutable search_path warning from the generic timestamp trigger.
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

-- 2. Keep the public waitlist API anonymous-only. Authenticated staff use the
-- backend service key and do not need direct RPC access.
REVOKE EXECUTE ON FUNCTION public.join_website_waitlist(text, boolean, text, text)
  FROM authenticated;
GRANT EXECUTE ON FUNCTION public.join_website_waitlist(text, boolean, text, text)
  TO anon;

-- 3. Remove legacy broad/public policies now that the scoped authenticated
-- policies are installed. This also removes auth.uid() init-plan warnings.
DROP POLICY IF EXISTS "Users can only access their own clients" ON public.clients;
DROP POLICY IF EXISTS "Users can only access their own tasks" ON public.compliance_tasks;
DROP POLICY IF EXISTS "Users can only access their own documents" ON public.documents;
DROP POLICY IF EXISTS "Users can create their own document metadata" ON public.documents_metadata;
DROP POLICY IF EXISTS "Users can delete their own document metadata" ON public.documents_metadata;
DROP POLICY IF EXISTS "Users can read their own document metadata" ON public.documents_metadata;
DROP POLICY IF EXISTS "Users can update their own document metadata" ON public.documents_metadata;
DROP POLICY IF EXISTS "Users can only access their own messages" ON public.whatsapp_messages;
DROP POLICY IF EXISTS "Users can only view their own profile" ON public.user_profiles;
DROP POLICY IF EXISTS "Users can only insert their own profile" ON public.user_profiles;
DROP POLICY IF EXISTS "Users can only update their own profile" ON public.user_profiles;
DROP POLICY IF EXISTS "Users can view active filing types" ON public.filing_types;
DROP POLICY IF EXISTS "Users can view active countries" ON public.supported_countries;
DROP POLICY IF EXISTS "Users can read their own notifications" ON public.notifications;
DROP POLICY IF EXISTS "Users can update their own notifications" ON public.notifications;

-- The documents table had only the old broad policy. Preserve owner access
-- with a cached auth.uid() call and an UPDATE/INSERT ownership check.
DROP POLICY IF EXISTS documents_select_own ON public.documents;
CREATE POLICY documents_select_own ON public.documents
  FOR ALL TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

-- 4. Replace remaining policies that directly call auth.uid() per row.
DROP POLICY IF EXISTS ca_client_relationships_self ON public.ca_client_relationships;
CREATE POLICY ca_client_relationships_self ON public.ca_client_relationships
  FOR SELECT TO authenticated
  USING (ca_user_id = (SELECT auth.uid()) OR client_user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS ca_user_profiles_self ON public.ca_user_profiles;
CREATE POLICY ca_user_profiles_self ON public.ca_user_profiles
  FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS client_user_profiles_self ON public.client_user_profiles;
CREATE POLICY client_user_profiles_self ON public.client_user_profiles
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Users can manage their own client filing types" ON public.client_filing_types;
CREATE POLICY "Users can manage their own client filing types" ON public.client_filing_types
  FOR ALL TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS telegram_link_tokens_owner ON public.telegram_link_tokens;
CREATE POLICY telegram_link_tokens_owner ON public.telegram_link_tokens
  FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.clients c
    WHERE c.id = telegram_link_tokens.client_id
      AND c.user_id = (SELECT auth.uid())
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.clients c
    WHERE c.id = telegram_link_tokens.client_id
      AND c.user_id = (SELECT auth.uid())
  ));

DROP POLICY IF EXISTS telegram_messages_owner ON public.telegram_messages;
CREATE POLICY telegram_messages_owner ON public.telegram_messages
  FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.clients c
    WHERE c.id = telegram_messages.client_id
      AND c.user_id = (SELECT auth.uid())
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.clients c
    WHERE c.id = telegram_messages.client_id
      AND c.user_id = (SELECT auth.uid())
  ));

-- 5. The following tables are backend-only. They already have RLS enabled and
-- public-role table privileges revoked; explicit deny policies remove the
-- informational "RLS enabled, no policy" findings without exposing data.
DO $$
DECLARE
  table_name text;
  backend_only_tables constant text[] := ARRAY[
    'ai_usage_log',
    'api_rate_limits',
    'auth_email_verification_challenges',
    'client_deletion_audit',
    'document_file_activity',
    'document_upload_reservations',
    'document_versions',
    'extraction_events',
    'extraction_runs',
    'extraction_versions',
    'filing_case_documents',
    'filing_cases',
    'filing_data_versions',
    'filing_field_definitions',
    'filing_form_definitions',
    'integration_secrets',
    'invoice_record_versions',
    'invoice_records',
    'invoice_review_requests',
    'storage_cleanup_jobs',
    'website_waitlist'
  ];
BEGIN
  FOREACH table_name IN ARRAY backend_only_tables LOOP
    IF to_regclass(format('public.%I', table_name)) IS NOT NULL THEN
      EXECUTE format('DROP POLICY IF EXISTS backend_only_deny ON public.%I', table_name);
      EXECUTE format(
        'CREATE POLICY backend_only_deny ON public.%I FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)',
        table_name
      );
    END IF;
  END LOOP;
END;
$$;

-- 6. Add covering indexes for every currently unindexed public foreign key.
CREATE INDEX IF NOT EXISTS ai_usage_log_document_id_idx ON public.ai_usage_log (document_id);
CREATE INDEX IF NOT EXISTS ca_client_relationships_ca_code_idx ON public.ca_client_relationships (ca_code);
CREATE INDEX IF NOT EXISTS ca_client_relationships_client_code_idx ON public.ca_client_relationships (client_code);
CREATE INDEX IF NOT EXISTS client_filing_types_filing_type_id_idx ON public.client_filing_types (filing_type_id);
CREATE INDEX IF NOT EXISTS compliance_tasks_client_id_idx ON public.compliance_tasks (client_id);
CREATE INDEX IF NOT EXISTS document_file_activity_client_id_idx ON public.document_file_activity (client_id);
CREATE INDEX IF NOT EXISTS document_file_activity_user_id_idx ON public.document_file_activity (user_id);
CREATE INDEX IF NOT EXISTS documents_client_id_idx ON public.documents (client_id);
CREATE INDEX IF NOT EXISTS extracted_fields_client_id_idx ON public.extracted_fields (client_id);
CREATE INDEX IF NOT EXISTS extracted_fields_document_id_idx ON public.extracted_fields (document_id);
CREATE INDEX IF NOT EXISTS extraction_events_client_id_idx ON public.extraction_events (client_id);
CREATE INDEX IF NOT EXISTS extraction_events_document_id_idx ON public.extraction_events (document_id);
CREATE INDEX IF NOT EXISTS extraction_runs_client_id_idx ON public.extraction_runs (client_id);
CREATE INDEX IF NOT EXISTS extraction_versions_client_id_idx ON public.extraction_versions (client_id);
CREATE INDEX IF NOT EXISTS extraction_versions_created_by_idx ON public.extraction_versions (created_by);
CREATE INDEX IF NOT EXISTS extraction_versions_extraction_run_id_idx ON public.extraction_versions (extraction_run_id);
CREATE INDEX IF NOT EXISTS filing_cases_user_id_idx ON public.filing_cases (user_id);
CREATE INDEX IF NOT EXISTS filing_data_versions_approved_by_idx ON public.filing_data_versions (approved_by);
CREATE INDEX IF NOT EXISTS filing_data_versions_created_by_idx ON public.filing_data_versions (created_by);
CREATE INDEX IF NOT EXISTS filing_data_versions_rejected_by_idx ON public.filing_data_versions (rejected_by);
CREATE INDEX IF NOT EXISTS storage_cleanup_jobs_portal_user_id_idx ON public.storage_cleanup_jobs (portal_user_id);
CREATE INDEX IF NOT EXISTS telegram_link_tokens_client_id_idx ON public.telegram_link_tokens (client_id);

-- 7. Remove duplicate non-constraint indexes. For duplicated UNIQUE
-- constraints, keep the *_key constraint-backed index and remove the older
-- duplicate constraint so uniqueness remains enforced exactly once.
DROP INDEX IF EXISTS public.idx_client_filing_types_user_id_account_delete;
DROP INDEX IF EXISTS public.idx_document_upload_reservations_created_by_account_delete;
DROP INDEX IF EXISTS public.idx_document_upload_reservations_owner_user_id_account_delete;
DROP INDEX IF EXISTS public.idx_document_versions_created_by_account_delete;
DROP INDEX IF EXISTS public.idx_integration_secrets_owner_user_id_account_delete;
DROP INDEX IF EXISTS public.telegram_link_tokens_token_hash_unique;
DROP INDEX IF EXISTS public.telegram_messages_provider_direction_unique;

ALTER TABLE public.filing_types
  DROP CONSTRAINT IF EXISTS filing_types_country_code_unique;
ALTER TABLE public.supported_countries
  DROP CONSTRAINT IF EXISTS supported_countries_code_unique;

COMMIT;

-- 8. Review-only diagnostics for unused indexes. Do not drop an index solely
-- because it is currently unused: advisor statistics reset after restart and
-- may not include the ITR filing season workload.
-- SELECT schemaname, relname AS table_name, indexrelname AS index_name,
--        idx_scan, pg_size_pretty(pg_relation_size(indexrelid)) AS size
-- FROM pg_stat_user_indexes
-- WHERE schemaname = 'public' AND idx_scan = 0
-- ORDER BY pg_relation_size(indexrelid) DESC;
