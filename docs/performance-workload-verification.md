# Performance workload verification

## Local behavior

- The shared scheduler runs one task at a time. Idle extraction, storage cleanup, Telegram and email polling back off to their configured caps. Busy queues return to their base delays.
- Website verification cleanup has its own 15-minute schedule. Email delivery remains in the application worker.
- Desktop conversation, preview and unread refreshes use a 60-second visible-window fallback. Local Telegram changes trigger refreshes immediately. Other devices are observed on the next refresh. A cross-device subscription is not implemented.
- Document and deadline lists support `limit` and `offset` with `pagination.nextOffset`. The desktop follows pages. Requests without pagination retain the previous response.
- The existing `/api/v1/health` endpoint is lightweight. Detailed extraction readiness is cached for 60 seconds in the backend. The status checker enforces a minimum 60-second probe interval and batches database writes every five cycles.

## Deployment checks

1. Record CPU, Data API success rate, request counts and queue latency over the same representative window. Repeat after deployment for at least one day.
2. Validate the two existing SQL files in a separate staging database before requesting production approval. Verify unread counts for test users, concurrent claims, stale attempts and renewals. Preserve the previous function definitions for rollback. Apply the schema changes before deploying code that requires them.
3. Check deployed status-checker settings and compare monitor logs with request timestamps. A five-second source has not been established. A local-cache log alone does not establish whether a database write succeeded.
4. Measure extraction memory and CPU on representative documents before selecting worker capacity. Compare regional latency on staging before considering a separate service. Paid resources require approval.
5. Evaluate database-only scheduled cleanup separately. External delivery remains in the application.

The remote `fix/production-504-incident` head at `7a232c6` contains onboarding changes and edits to the desktop API client. It has not been merged. Coordinate the shared API file when integrating that branch.

Targets are database CPU below 80%, Data API success above 99.5%, correct unread counts, no duplicate job completion, and queue latency within the agreed requirements. Live results require deployment and observation.
