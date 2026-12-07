-- Apply after extraction_versioning.sql.
-- Deterministic worker results are immutable extraction versions too.
BEGIN;

ALTER TABLE public.extraction_versions
  DROP CONSTRAINT IF EXISTS extraction_versions_version_kind_check;

ALTER TABLE public.extraction_versions
  ADD CONSTRAINT extraction_versions_version_kind_check
  CHECK (version_kind IN ('ai', 'ai_rerun', 'deterministic', 'edit', 'restore'));

COMMIT;

-- Verification:
-- SELECT pg_get_constraintdef(oid)
-- FROM pg_constraint
-- WHERE conrelid = 'public.extraction_versions'::regclass
--   AND conname = 'extraction_versions_version_kind_check';
