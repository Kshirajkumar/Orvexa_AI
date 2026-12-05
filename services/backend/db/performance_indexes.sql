-- Idempotent composite & partial indexes for high-frequency Orvexa backend queries.
-- Safe to apply on existing Supabase databases without altering data or RLS policies.

-- 1. Documents list & client tree queries filter by client_id, deletion_requested_at IS NULL,
--    and order by created_at DESC.
CREATE INDEX IF NOT EXISTS idx_documents_client_active_created
  ON documents_metadata(client_id, created_at DESC)
  WHERE deletion_requested_at IS NULL;

-- 2. WhatsApp message thread & history lookups filter by client_id and order by timestamp DESC.
CREATE INDEX IF NOT EXISTS idx_whatsapp_client_timestamp
  ON whatsapp_messages(client_id, timestamp DESC);

-- 3. Compliance deadlines list & upcoming queries filter by client_id and order by due_date ASC.
CREATE INDEX IF NOT EXISTS idx_compliance_client_due_date
  ON compliance_tasks(client_id, due_date ASC);

-- 4. Extracted fields lookups by document_id and client_id.
CREATE INDEX IF NOT EXISTS idx_extracted_fields_document_id
  ON extracted_fields(document_id);

CREATE INDEX IF NOT EXISTS idx_extracted_fields_client_id
  ON extracted_fields(client_id);
