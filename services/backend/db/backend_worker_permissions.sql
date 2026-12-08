-- Restore the server-only permissions required by backend workers.
-- Run after document_lifecycle.sql, inbox_automation.sql, and website_email_outbox.sql.
-- These grants do not expose any table or function to anon/authenticated.

GRANT USAGE ON SCHEMA public TO service_role;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.storage_cleanup_jobs, public.document_upload_reservations
  TO service_role;

-- client_portal_access is used by both staff routes and portal authentication.
-- Keep the grant here as an idempotent repair for projects where the portal
-- migration was applied before its service-only grant or later grants changed.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.client_portal_access
  TO service_role;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.client_deletion_audit
  TO service_role;

-- Durable extraction review routes read these tables directly and update queue
-- state through the RPCs below. Keep these grants in the same repair script so
-- a fresh Render/Supabase deployment cannot restore only half of the backend.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.extraction_review_sessions,
             public.extraction_review_session_items,
             public.extraction_versions
  TO service_role;

GRANT SELECT
  ON TABLE public.supported_country_timezones
  TO service_role;

GRANT EXECUTE ON FUNCTION public.start_extraction_review_session(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.append_extraction_review_session_items(uuid, uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.update_extraction_review_session_item(uuid, uuid, uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.cancel_extraction_review_session(uuid, uuid) TO service_role;

GRANT EXECUTE ON FUNCTION public.claim_storage_cleanup_job() TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_storage_cleanup_job(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_storage_cleanup_job(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.retry_storage_cleanup_job(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_client_cleanup_job(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.retry_client_auth_cleanup_job(uuid, text) TO service_role;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.telegram_message_schedules
  TO service_role;

GRANT EXECUTE
  ON FUNCTION public.claim_due_telegram_message_schedules(integer)
  TO service_role;
GRANT EXECUTE
  ON FUNCTION public.finish_telegram_message_schedule(uuid, boolean, text, timestamptz)
  TO service_role;

GRANT SELECT ON TABLE public.website_email_templates TO service_role;

GRANT EXECUTE ON FUNCTION public.cleanup_expired_website_email_verifications() TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_website_email_outbox(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_website_email_outbox(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_website_email_outbox(uuid, text) TO service_role;

NOTIFY pgrst, 'reload schema';
