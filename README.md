# Orvexa

**AI-assisted practice workflow software for Chartered Accountants and accounting firms.**

Orvexa is a Tauri desktop app backed by an Express API and Supabase. It supports client and document management, client-portal uploads, AI-assisted extraction with accountant review, Telegram messaging and reminders, compliance tracking, and document versioning. Orvexa is not a tax-filing or government-submission system; see the [PRD](docs/PRD.md) for the longer-term product vision.

Client tax files, uploads, and generated documents are stored in the private Supabase Storage bucket (`taxflow-intake`). Supabase Database stores metadata and extracted results.

---

## Current application capabilities

For the detailed, dated baseline, see [Product Status](docs/product-status.md). “Built” means implemented in the repository; it does not automatically mean production-configured.

| Subsystem / Module | State | Current capability |
|---|:---:|---|
| **Desktop application** (Tauri v2, React 18, TypeScript) | Built | Client, files, extraction/review, deadlines, messaging, generation, onboarding, profile, settings, and subscription screens. |
| **Backend API** (Node.js, Express 5) | Built | Authenticated domain APIs for clients, documents, portal, extraction, review, deadlines, generation, messaging, notifications, and cleanup. |
| **Client portal and document storage** | Configuration required | Portal invitations and uploads use private Supabase Storage; apply the documented database migrations before enabling them. |
| **AI extraction and review** | Configuration required | All document extraction runs through the backend-owned isolated deterministic worker first. If AI fallback is required, a saved desktop OpenRouter key is used directly from that device with its selected model and no model failover; otherwise the backend can use Gemini only when the practice explicitly approves third-party document processing. Results are schema-checked and require human review. |
| **Invoice review** | Configuration required | GST invoice review detects duplicate originals/matches, records approved versions, and saves a versioned JSON export in the private `Extracted` folder. Requires the invoice-review SQL migrations. |
| **Telegram** | Configuration required | Text messaging, client linking, and scheduled reminders. Telegram is not a document-transfer channel; clients upload through the secure portal. |
| **WhatsApp** | Configuration required | Backend webhook, status, and outbound messaging integration; enablement depends on valid Meta credentials and webhook configuration. |

### Important product boundary

Orvexa currently manages tax-practice work and prepares/reviews supporting documents. It does not generate official GSTR/ITR filing artifacts, submit returns to government portals, provide a complete accounting ledger, or replace Tally/Zoho Books. Those are roadmap capabilities, not current claims.

Legacy identifiers such as the `taxflow-intake` storage bucket and `com.taxflow.ai` bundle ID remain for compatibility; they are not the customer-facing product name.

---

## Architecture

```
+--------------------------------------------------------+
| Desktop Application (Tauri v2 + React + TypeScript)     |
+------------------------------+-------------------------+
                               | REST API
                               v
+--------------------------------------------------------+
| Express API (services/backend)                         |
| auth, clients, documents, extraction, schedules, etc.  |
+------------------------------+-------------------------+
                               |
               +---------------+----------------+
               v                                v
+---------------------------+       +---------------------------+
| Supabase Database         |       | Private Supabase Storage  |
| metadata, logs, extracted  |       | originals and outputs     |
| values                    |       | (taxflow-intake)           |
+---------------------------+       +---------------------------+
```

### Storage & Security Principles
1. **Never store raw PDFs or sensitive files directly in database rows**: Store originals and generated documents in the private Supabase Storage bucket; keep structured metadata and extraction results in Supabase Database.
2. **Account-scoped cloud objects**: Store objects under `{user_id}/{client_id}/{year}/{month}/{document_id}_{filename}` and validate ownership before every download or deletion. Extracted fields remain attached to the document metadata.
3. **Telegram is not document storage**: Telegram media from linked active clients is not downloaded or stored. The bot responds with a privacy notice and the client's portal invitation or sign-in link; documents must be uploaded through the secure client portal.
4. **Row Level Security (RLS)**: Database policies are defined to isolate account-owned practice data while allowing shared default templates. Apply the migrations and verify policies on the target Supabase project before deployment.

The backend runs the isolated deterministic worker first. If AI fallback is needed, the desktop uses a saved OpenRouter key (kept in Windows Credential Manager) to send the original retrieved through the authenticated private-storage API directly to OpenRouter; the key never reaches Orvexa's backend. The selected OpenRouter model is used without model failover for extraction. If no local key is saved, the backend may send the original to Google Gemini only when `GEMINI_DOCUMENT_PROCESSING_APPROVED=true`; Gemini fallback is disabled by default. Automated PII redaction is not implemented. Obtain the practice's approval for the chosen provider's processing and data-handling terms before sending client documents. The isolated worker itself receives no Supabase, database, or AI provider credentials.

---

## Database setup & migrations

To set up or refresh your Supabase database:

1. **Core Database Schema**: Run [`services/backend/db/schema.sql`](services/backend/db/schema.sql) in your Supabase SQL Editor to initialize users, clients, documents, and compliance deadlines.
2. **Full Inbox, Templates & Scheduling Setup**: Run [`services/backend/db/inbox_full_setup.sql`](services/backend/db/inbox_full_setup.sql). This is an all-in-one idempotent script that sets up:
   - Supported countries and client time zones (India, US, UAE, Singapore, UK)
   - Message templates table with all 9 default templates and RLS policies
   - Telegram message schedules table with one-time & daily cron constraints
   - Schedule worker stored procedures (`claim_due_telegram_message_schedules`, `finish_telegram_message_schedule`)
   - Auto-healing queries for clients missing country association.
3. **Document lifecycle**: Apply [`services/backend/db/document_lifecycle.sql`](services/backend/db/document_lifecycle.sql) and then [`services/backend/db/document_lifecycle_fk_indexes.sql`](services/backend/db/document_lifecycle_fk_indexes.sql) before using document versioning and durable storage cleanup. After applying `extraction_pipeline_v2.sql`, also apply [`services/backend/db/fix_document_pipeline_state_default.sql`](services/backend/db/fix_document_pipeline_state_default.sql) so document uploads that omit `pipeline_state` receive the database default.
4. **Invoice review and export**: Apply [`services/backend/db/invoice_review_workflow.sql`](services/backend/db/invoice_review_workflow.sql), then [`services/backend/db/invoice_review_source_idx.sql`](services/backend/db/invoice_review_source_idx.sql). These add duplicate-aware invoice review, review/version history, and the database functions used to save approved JSON exports. They require the core schema and document lifecycle migrations. If the workflow script was previously installed, reapply it to update the export-version category check.
5. **Unified extraction profiles and review queue**: First confirm the target already has the extraction-versioning schema (`extraction_versions`, `extraction_runs`, and the `save_extraction_version`/`approve_extraction_version` functions), as well as the document lifecycle columns. Apply [`services/backend/db/extraction_version_kind_deterministic.sql`](services/backend/db/extraction_version_kind_deterministic.sql) after the extraction-versioning schema so deterministic worker results can be recorded as versions. Then apply [`services/backend/db/extraction_field_aliases.sql`](services/backend/db/extraction_field_aliases.sql), [`services/backend/db/extraction_review_sessions.sql`](services/backend/db/extraction_review_sessions.sql), [`services/backend/db/reviewed_extraction_artifacts.sql`](services/backend/db/reviewed_extraction_artifacts.sql), and [`services/backend/db/extraction_review_password_retry.sql`](services/backend/db/extraction_review_password_retry.sql), in that order. These add system/practice field aliases, one active client queue per user with resumable item states, private immutable JSON artifacts, and durable password-retry states.
6. **Extraction runtime hardening**: After the core schema, document lifecycle, extraction pipeline v2, extraction versioning, and `extraction_runs.sql` are installed, apply [`services/backend/db/extraction_runtime_hardening.sql`](services/backend/db/extraction_runtime_hardening.sql). It adds usage-cost provenance, a service-role-only atomic extraction claim with stale-lease recovery, and removes direct authenticated document-metadata INSERT/UPDATE/DELETE/TRUNCATE access. Document writes must go through backend routes. Verify no direct client writes remain, then back up the database before applying.
7. **Telegram and client portal**: From `services/backend`, run `npm run migrate:telegram` with `DATABASE_URL` set for the same project. Follow the [Telegram integration guide](docs/telegram-integration.md) for portal, bucket, and relay setup.
8. **Backend worker permissions**: After applying the document lifecycle, inbox automation, and website email outbox schemas, run [`services/backend/db/backend_worker_permissions.sql`](services/backend/db/backend_worker_permissions.sql) in the same project's Supabase SQL Editor. This grants worker access only to `service_role`; never grant these permissions to `anon` or `authenticated`.
   For an existing database where the user-scoped functions are already installed, also apply [`services/backend/db/hotfix_definer_execute_grants.sql`](services/backend/db/hotfix_definer_execute_grants.sql) to revoke direct `anon`/`authenticated` execution and retain backend `service_role` access.
9. **Extraction FK indexes**: Apply [`services/backend/db/extraction_fk_indexes.sql`](services/backend/db/extraction_fk_indexes.sql) after the extraction aliases, extraction pipeline, and email outbox schemas. It covers the advisor-reported foreign-key scans for extraction jobs, aliases, and the email outbox.
10. **Extraction error diagnostics**: Apply [`services/backend/db/extraction_error_column.sql`](services/backend/db/extraction_error_column.sql) after the document lifecycle schema. It adds the durable `documents_metadata.extraction_error` field used by quarantine and password-protected-document states.
11. **Content-aware extraction retries**: For existing databases, apply [`services/backend/db/extraction_job_document_digest.sql`](services/backend/db/extraction_job_document_digest.sql) after `extraction_pipeline_v2.sql`. It changes job uniqueness to include the document content digest without rewriting active or historical jobs and installs the firm-scoped retry RPC for `POST /api/v1/extraction/jobs/:jobId/retry`.

---

### Existing local-document migration

Before deploying the cloud-only document routes, apply `services/backend/db/migrate_cloud_document_storage.sql` to the same Supabase project. Configure `SUPABASE_STORAGE_BUCKET=taxflow-intake`, and run `npm run migrate:storage` from `services/backend` with valid `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, and `VAULT_PATH`. The migration script uploads metadata-linked local files, verifies each cloud copy by SHA-256, and records the private object path. It does not delete local source files. Review each result and verify all files before removing any legacy copies. Files outside the configured legacy vault or larger than the bucket's 20 MiB limit are reported and left untouched.

## Getting started

### Prerequisites
- **Node.js**: v18.0.0 or higher
- **Rust & Cargo**: stable toolchain via [rustup.rs](https://rustup.rs)
- **Windows**: Microsoft C++ Build Tools & WebView2

### 1. Configure the backend

```bash
cd services/backend
npm install
```

Create `services/backend/.env` from `.env.example` (for example, in PowerShell run `Copy-Item .env.example .env`).

Edit `services/backend/.env` with your credentials:

```ini
PORT=5000
SUPABASE_URL=https://your-project-id.supabase.co
SUPABASE_SECRET_KEY=your-supabase-secret-key
SUPABASE_PUBLISHABLE_KEY=your-supabase-publishable-key
SUPABASE_STORAGE_BUCKET=taxflow-intake
CLIENT_PORTAL_URL=https://www.getorvexa.in
GEMINI_API_KEY=your-google-gemini-api-key
GEMINI_MODEL=gemini-2.5-flash
GEMINI_DOCUMENT_PROCESSING_APPROVED=false
TELEGRAM_BOT_TOKEN=your-telegram-bot-token
TELEGRAM_BOT_USERNAME=@YourPracticeBot
TELEGRAM_WEBHOOK_SECRET=your-secure-webhook-secret
WHATSAPP_PHONE_NUMBER_ID=your-phone-number-id
WHATSAPP_ACCESS_TOKEN=your-whatsapp-access-token
WHATSAPP_VERIFY_TOKEN=your-long-random-webhook-verification-token
WHATSAPP_APP_SECRET=your-meta-app-secret
```

### Render backend deployment

Use the Docker runtime with the repository root as the Render service root and `services/backend/Dockerfile` as the Dockerfile path. The root build context is required because the backend imports shared extraction contracts from `packages/extraction-contracts`. The image installs Python dependencies and native Tesseract OCR together. Set the required backend secrets and Supabase settings in Render's environment configuration; do not add `.env` to the image. Keep `GEMINI_DOCUMENT_PROCESSING_APPROVED=false` unless the practice has approved Google's processing of its document data; enabling it sends the original document to Gemini without automated PII redaction. If provider prices are configured, set both `GEMINI_INPUT_COST_PER_MILLION_USD` and `GEMINI_OUTPUT_COST_PER_MILLION_USD`; otherwise usage costs remain explicitly unknown.

Configure Render's health check path as `/api/v1/health/ready`, not the liveness endpoint. After deployment, readiness must return HTTP 200 before extraction traffic is accepted. It verifies Python worker dependencies, required database tables, the private Storage bucket, the async queue table when enabled, and the required ClamAV scanner. The protected `/api/v1/health/detailed` endpoint with `x-ops-token` provides operational diagnostics. The public `/api/v1/health` endpoint only proves that Node/Express is running.

### Keep-alive and status monitor

In production, the backend keep-alive worker starts automatically unless `RUN_WORKERS=false` or `KEEP_ALIVE_ENABLED=false`. The Render Blueprint configures one-minute HTTPS checks to the status service and backend health endpoint, with direct Render URLs as fallbacks. The status service independently probes the backend every minute. The worker also records incoming request activity; its detailed metrics are available only from the ops-token-protected `/api/v1/health/detailed` endpoint.

Both repositories include a GitHub Actions workflow that checks both services every five minutes and falls back from the custom domain to the Render URL. Keep the workflows enabled on each repository's default branch. A running peer can wake a sleeping service; if both services are stopped, the external GitHub schedule is the wake-up source. This is best-effort on Render's free plan—scheduled workflows can be delayed, and free instance-hour limits or platform incidents can still stop services.

### 2. Run development

You can run both backend and desktop UI concurrently using the built-in runner:

```bash
cd apps/desktop
npm run dev:full
```

Or run them individually:
```bash
# Terminal 1: Backend API
cd services/backend
npm run dev

# Terminal 2: Desktop Tauri Shell
cd apps/desktop
npm run tauri dev
```

### 3. Build a Windows installer (.msi / .exe)

```bash
cd apps/desktop
npm run tauri build
```
The compiled release installer will be generated in `apps/desktop/src-tauri/target/release/bundle/msi/`.

---

## API overview

Base URL: `http://localhost:5000/api/v1`

| Endpoint | Methods | Description |
|---|---|---|
| `/health` | `GET` | Backend and integration status |
| `/auth/*`, `/client-portal/*` | Multiple | Staff authentication and client portal workflows |
| `/clients/*`, `/documents/*` | Multiple | Client and private document management, downloads, versions, and review status |
| `/extraction/process` | `POST` | Run configured backend AI extraction on a stored document |
| `/extraction/aliases` | `GET`, `POST`; `DELETE /extraction/aliases/:id` | Read system aliases and manage practice-owned overrides for a document category |
| `/extraction/review-sessions/*` | Multiple | Create, resume, update, and cancel a durable one-client review queue |
| `/extraction/save` | `POST` | Retired; returns `410` because extraction results must come from the backend pipeline |
| `/extraction/review` | `POST` | Save reviewed GST invoice data, detect duplicates, and save its common private reviewed JSON artifact |
| `/extraction/pending`, `/extraction/ai-usage` | `GET` | Review queue and AI usage |
| `/deadlines/*`, `/generate/*` | Multiple | Compliance deadlines and generated outputs |
| `/schedules/*`, `/templates/*`, `/telegram/*`, `/whatsapp/*` | Multiple | Messaging, templates, scheduled reminders, and webhooks |
| `/storage-cleanup/*`, `/notifications/*`, `/metadata/*`, `/chat/*` | Multiple | Cleanup operations, notifications, metadata, and assistant APIs |

This is a feature overview, not a complete request/response contract. Route behavior and permissions are implemented in `services/backend/routes/`.

---

## 🗺️ Roadmap & Future Phases

The detailed status classification is maintained in [docs/product-status.md](docs/product-status.md). The items below are roadmap work, not shipped functionality:

- [x] Full database-driven message templates with dynamic `{name}` and `{portalLink}` placeholders
- [x] Row Level Security (RLS) separating system defaults from CA private templates
- [x] Mid-sized floating modal dialog for template creation and editing
- [x] Server-side Telegram scheduled reminders with multi-country timezone support
- [x] Auto-healing country and timezone assignment for practice clients
- [ ] Automated end-to-end integration test suite (the backend currently has Node.js unit tests; `npm test` runs them)
- [ ] Multi-staff role permissions (Partner, Senior Associate, Article Trainee)
- [x] Reviewed GST invoice records with private, versioned JSON exports (requires the invoice-review migrations)
- [x] Practice-owned extraction field-alias overrides, durable single-client review sessions, sequential review, and private reviewed JSON artifacts (requires the unified extraction migrations)
- [ ] Official-schema GSTR-1, GSTR-3B, and ITR filing outputs and government submission after explicit human approval
- [ ] Agent-run orchestration with visible plans, live action stream, and review gates across complete filing tasks
- [ ] Books, inventory, bank reconciliation, e-invoicing/e-way bills, payroll, reporting, and multi-staff permissions
- [ ] Mobile/web review clients, public API/marketplace, and accounting-system migration parity

---

**Orvexa**: Reducing administrative friction so Chartered Accountants can focus on advisory.
