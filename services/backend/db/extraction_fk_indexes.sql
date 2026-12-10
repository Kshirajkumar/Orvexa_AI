-- Covering indexes for extraction and email-outbox foreign keys identified by Supabase advisors.
-- Safe to rerun; these are additive and do not change access control.

CREATE INDEX IF NOT EXISTS extraction_jobs_document_id_idx
  ON public.extraction_jobs (document_id);

CREATE INDEX IF NOT EXISTS reconciliation_results_client_id_idx
  ON public.reconciliation_results (client_id, fy, updated_at DESC);

CREATE INDEX IF NOT EXISTS extraction_field_aliases_created_by_idx
  ON public.extraction_field_aliases (created_by);

CREATE INDEX IF NOT EXISTS website_email_outbox_template_key_idx
  ON public.website_email_outbox (template_key);
