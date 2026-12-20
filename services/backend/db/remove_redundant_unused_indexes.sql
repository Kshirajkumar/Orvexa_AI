-- Remove only demonstrably redundant / superseded indexes.
-- Applied to the Orvexa Supabase project via migration
-- remove_redundant_unused_indexes.
--
-- The remaining unused-index Advisor candidates are intentionally retained
-- where they support foreign-key actions, account deletion, TTL cleanup,
-- or product workflows that may not have run during the observed workload.

BEGIN;

-- user_profiles.id is already indexed by its PRIMARY KEY.
DROP INDEX IF EXISTS public.idx_user_profiles_id_account_delete;

-- client_portal_access.client_id and user_id already have UNIQUE indexes.
-- Those unique indexes serve these equality lookups more directly.
DROP INDEX IF EXISTS public.idx_client_portal_access_user_id_account_delete;
DROP INDEX IF EXISTS public.client_portal_access_status_idx;
DROP INDEX IF EXISTS public.client_portal_access_user_active_idx;

-- Per-user template queries and account deletion filter on a non-NULL user_id.
-- The existing partial index (user_id) WHERE user_id IS NOT NULL covers them.
DROP INDEX IF EXISTS public.idx_message_templates_user_id_account_delete;

-- The existing used composite index starts with owner_user_id and also serves
-- owner_user_id equality lookups and its FK cleanup path.
DROP INDEX IF EXISTS public.idx_telegram_message_schedules_owner_user_id_account_delete;

-- Existing composite indexes retain these leading-column lookups and also
-- support the application's created_at ordering.
DROP INDEX IF EXISTS public.extraction_events_client_id_idx;
DROP INDEX IF EXISTS public.extraction_events_document_id_idx;
DROP INDEX IF EXISTS public.extraction_versions_client_id_idx;

-- The current Orvexa status monitor reads recent history by checked_at and
-- aggregates endpoint information in memory; it does not filter by endpoint_id.
-- Keep idx_status_probe_logs_checked_at, which is actively used for history reads.
DROP INDEX IF EXISTS public.idx_status_probe_logs_endpoint_checked;

COMMIT;
