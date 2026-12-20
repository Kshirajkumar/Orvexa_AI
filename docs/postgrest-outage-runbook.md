# Supabase Data API outage runbook

This runbook covers PGRST002/PGRST003 incidents. The incident report’s pool-wedge diagnosis is a working hypothesis until Supabase confirms it.

## Incident response

1. Declare the incident and stop deploys to the affected backend branch. Pause Render autodeploy for the incident only if the owner authorizes that dashboard change.
2. Check backend instance count and recent deploy overlap. Check the status checker’s `PROBE_INTERVAL_MS` in Render; the repository default is 60 seconds. Do not suspend the status service without owner approval.
3. Capture UTC timestamps, PostgREST access/error logs, Data API health alerts, database health, and backend request metrics. Do not include credentials or user document contents in a support case.
4. Ask Supabase Support to investigate/restart the hosted Data API if the database is healthy while PostgREST remains unavailable. Include project reference `hqrwiklerptzqxnubmpv`, UTC window, PGRST002/PGRST003 counts, and relevant sanitized evidence.
5. Confirm successful Data API responses, no active Data API alert, and no new PGRST002/PGRST003 before resuming deploys or worker activity. Do not repeatedly retry failed document extraction jobs during recovery.

## Worker controls and release order

- Enable Supabase Auth leaked-password protection through the Auth configuration workflow, then record the setting and verify it in the project dashboard. This is a production setting and was not changed locally.
- `RUN_WORKERS=false` pauses extraction queue, storage cleanup, Telegram schedules, and website email work. The keep-alive worker remains independent so the Render free service can stay awake.
- Before deploying the scheduler build, apply `npm run migrate:telegram-unread-counts` and `npm run migrate:extraction-claim-hot-path` in a controlled database window. These commands were not run as part of the code change. Each SQL file sends one `NOTIFY pgrst, 'reload schema'`; watch PostgREST logs after each migration.
- Keep exactly one worker-enabled backend instance until a cross-instance scheduler/lease strategy has been verified. The scheduler’s concurrency bound is process-local.
- OCR is disabled by default with `ORVEXA_OCR_ENABLED=false`. Enable only on a separately provisioned worker with capacity for PaddleOCR; the current backend image still contains Paddle dependencies.

## Monitoring targets

- 2xx response rate above 99.5%; zero PGRST002/PGRST003.
- Record per-route request volume and p95 latency, plus scheduled worker idle/processed/error rates.
- Confirm seven consecutive days without PGRST002/PGRST003 before closing the incident. Compare idle DB call volume to a measured pre-change baseline; the report’s 80–90% reduction is an estimate, not an observed result.

## Architecture follow-ups

- Evaluate a new Render service in Singapore and a controlled cutover toward Supabase ap-south-1. Do not change the existing service region in place.
- Use a Supabase branch for load tests only after the branch cost is approved.
- Keep DB-native cleanup in Postgres cron only when it does not need external Storage/Auth/Telegram/Resend APIs. Keep those external operations in an application or dedicated worker.
- Keep timers that call APIs behind the shared worker scheduler. Realtime/SSE, additional caching infrastructure, and multi-instance coordination need separate design and capacity checks before provisioning.
