-- Production Hardening Fixes (2026-12-04)
-- Safe to run multiple times (idempotent). Run in Supabase SQL Editor.

BEGIN;

-- 1. Fix WhatsApp webhook deduplication index so PostgREST ON CONFLICT (wa_message_id) works.
-- Standard PostgreSQL UNIQUE indexes already allow multiple NULLs, whereas a partial index
-- (WHERE wa_message_id IS NOT NULL) causes Postgres error 42P10 on ON CONFLICT (wa_message_id).
DELETE FROM public.whatsapp_messages a
USING public.whatsapp_messages b
WHERE a.wa_message_id IS NOT NULL
  AND a.wa_message_id = b.wa_message_id
  AND a.ctid < b.ctid;

DROP INDEX IF EXISTS public.whatsapp_messages_wa_message_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_wa_message_id_key
  ON public.whatsapp_messages (wa_message_id);

-- 2. Normalized client phone digits column + index for scalable exact WhatsApp matching.
ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS phone_digits TEXT
  GENERATED ALWAYS AS (
    CASE
      WHEN length(regexp_replace(coalesce(phone, ''), '\D', '', 'g')) = 12
        AND regexp_replace(coalesce(phone, ''), '\D', '', 'g') LIKE '91%'
      THEN substr(regexp_replace(coalesce(phone, ''), '\D', '', 'g'), 3)
      WHEN length(regexp_replace(coalesce(phone, ''), '\D', '', 'g')) = 11
        AND regexp_replace(coalesce(phone, ''), '\D', '', 'g') LIKE '0%'
      THEN substr(regexp_replace(coalesce(phone, ''), '\D', '', 'g'), 2)
      ELSE regexp_replace(coalesce(phone, ''), '\D', '', 'g')
    END
  ) STORED;

CREATE INDEX IF NOT EXISTS clients_phone_digits_idx
  ON public.clients (phone_digits);

NOTIFY pgrst, 'reload schema';

COMMIT;
