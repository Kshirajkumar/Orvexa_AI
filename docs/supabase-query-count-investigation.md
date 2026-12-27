# Supabase query count investigation

## Findings — 2026-12-23

The Orvexa production project reports 52,432,510 executions of the PostgREST request setup statement in `pg_stat_statements`. Its mean execution time was 0.0145 ms and total execution time was 760,291.66 ms. The global statistics reset timestamp was 2026-12-20 07:07 UTC. These counters do not identify a device or prove the number of HTTP requests.

Two read-only observations at 13:50:16 and 13:50:53 UTC showed the same count and total time. No increase was observed in this 37-second window. This cannot establish what caused the historical count or rule out bursts outside the window.

Available edge logs included requests to storage cleanup, Telegram scheduling and extraction lease sweeping endpoints. The backend scheduler calls these workers and backs off when idle. Extraction polling runs only when enabled. The website portal also periodically checks its session through the backend. The status checker has a minimum 60-second probe interval. These paths cannot be attributed to the historical count from the available logs alone.

The sole active database cron job observed was the daily status probe rollup and prune at 00:05 in its scheduler timezone. No connection to the top statement was established.

## Follow-up

- Repeat read-only counter snapshots over representative windows, recording timestamps and checking for statistics resets.
- Compare increases with edge request paths and backend worker logs. Check deployed instance counts and queue latency if a sustained increase appears.
- Review idle polling and duplicate instances if confirmed. Preserve busy-queue responsiveness and verify job completion and request rates after changes.
- Keep PostgREST's automatic request setup intact. Removing its statistics entry would not stop future executions.

## Verification

The scheduler, website email outbox and storage cleanup test files passed locally (15 tests). The observed local scheduler already has bounded idle backoff, including pre-existing uncommitted changes. No production database changes or new polling changes were made for this investigation. Deployment state and historical attribution remain unverified.
