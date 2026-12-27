-- Normalize legacy documents that predate extraction_status, then enforce a
-- stable initial state for future rows.
-- Apply after extraction_versioning.sql and its status-writing migrations.

UPDATE public.documents_metadata
SET extraction_status = CASE
  WHEN pipeline_state = 'APPROVED' OR status = 'Verified' THEN 'approved'
  WHEN pipeline_state = 'EXPORTED' THEN 'approved'
  WHEN pipeline_state = 'AWAITING_PASSWORD' THEN 'awaiting_password'
  WHEN pipeline_state = 'EXTRACTING' OR status = 'Processing' THEN 'processing'
  WHEN pipeline_state = 'NEEDS_REVIEW' OR pipeline_state = 'VALIDATED' THEN 'needs_review'
  WHEN pipeline_state = 'FAILED_RETRYABLE' OR pipeline_state = 'FAILED_TERMINAL' THEN 'extraction_failed'
  WHEN extracted_data IS NOT NULL THEN 'ai_extracted'
  ELSE 'uploaded'
END
WHERE extraction_status IS NULL;

ALTER TABLE public.documents_metadata
  ALTER COLUMN extraction_status SET DEFAULT 'uploaded',
  ALTER COLUMN extraction_status SET NOT NULL;

NOTIFY pgrst, 'reload schema';
