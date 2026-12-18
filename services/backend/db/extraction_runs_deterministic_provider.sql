-- Record deterministic Python-worker attempts in the durable extraction ledger.
-- Apply after extraction_runs.sql.
ALTER TABLE public.extraction_runs
  DROP CONSTRAINT IF EXISTS extraction_runs_provider_check;
ALTER TABLE public.extraction_runs
  ADD CONSTRAINT extraction_runs_provider_check
  CHECK (provider IN ('gemini', 'openrouter_local', 'deterministic_worker'));

NOTIFY pgrst, 'reload schema';
