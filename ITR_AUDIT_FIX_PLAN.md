# ITR Filing Hardening — Verification & Fix Plan

Branch under review: `codex/itr-filing-hardening` (head `0ed6629`), 8 ahead / 0 behind `main`.
No code was modified during this audit. All findings below were reproduced by reading source and running the backend test suite (142 pass / 0 fail locally).

## Verification summary (does each issue really exist?)

| ID | Exists? | Evidence |
|----|---------|----------|
| ITR-01 | Yes | `Extract.tsx` has no AY selector; upload call (Extract.tsx:554-562) omits `assessmentYear`; `documents.js:298` stores `assessmentYear.slice(0,10)` or default with no registry check; PATCH `documents.js:525` only regex-checks format. |
| ITR-02 | Yes | `filingWorkflow.js:21` returns hard-coded `...-v1.2`; ay2026 manifest `schemaVersion:"itr-ay2026-v1.2"` but its ITR1 source is `ITR-1_2026_Main_V1.1.json` (V1.1). |
| ITR-03 | Yes (filing route only) | `validateFilingData` (filingWorkflow.js:201-219) checks allowed keys + `official_sections` only; no per-field type/required. `formFieldRegistry` sets `required:false` (lines 127,135). Note: extraction path `validateExtractionData` DOES type-check via `matchesValue`, but still allows null/missing mandatory fields. contracts.json has `type` but no `required` metadata. |
| ITR-04 | Yes | `e2e/extraction-workflow.spec.ts` mocks every API via `page.route` (37-108) with generic success fallback (107); no field edit before approve. |
| ITR-05 | Partly | No `.github/workflows` (no CI). Tests DO run/pass locally; Playwright/build not executed here. "Unverified" is an environment/CI gap, not a failing test. |
| ITR-06 | Yes | `App.tsx:87-99` page map has no filing/ITR page; filing APIs unreachable from UI. |
| ITR-07 | Yes | `ExtractionReview.tsx` shows global warnings+score (256-262); `official_sections` is one JSON textarea (270); no per-field page/quote evidence. |
| ITR-08 | Yes | `filing.js:143-155` reads `upload_purpose_code` but never compares; upserts arbitrary `purpose_code`. |
| ITR-09 | Yes | `filing.js:252-261` reject = two separate writes (version then case), no RPC/transaction. |

## Root-cause themes
1. AY is treated as a server default, never a user choice, and never validated against the supported-year registry on the document routes.
2. Schema version is a string literal, not derived from per-form/per-AY official metadata.
3. Two validators with different strictness; the filing validator is the weak one and nothing enforces requiredness.
4. Tests prove UI wiring, not the real Supabase/AI/persistence path; no CI gate.
5. Filing backend exists without a front-end workspace; two writes without a transaction; purpose integrity not enforced.

---

## Fix plan (senior-dev sequencing, low-risk first)

### Phase 0 — Guardrails (do first)
- Branch from `codex/itr-filing-hardening`; keep `main` untouched until all phases pass.
- Add CI (`.github/workflows/ci.yml`): backend `npm test`, desktop `npm ci && npm run build`, Playwright `npm run test:e2e` (webServer uses `vite preview` after build). This closes ITR-05 structurally.
- No production data changes; all new DB objects go through migration SQL reviewed and applied to a non-prod Supabase project only.

### Phase 1 — ITR-01 Assessment year (High)
Goal: selected AY survives upload → metadata → prompt → validation → saved version.
- Frontend `Extract.tsx`:
  - Add an AY `<select>` (options from a shared `SUPPORTED_ASSESSMENT_YEARS` + labels) shown only when category is ITR1/ITR2 (and reused by filing workspace). Default to current supported AY but user-editable; disable while busy.
  - Thread `assessmentYear` through `QueueItem`, `uploadDocument({... assessmentYear})`, and `processDocumentExtraction(...)`.
  - Client-side guard: block start if ITR category and no AY chosen.
- `api.ts`: `processDocumentExtraction` already accepts params; add `assessmentYear` and send it to `/extraction/process` and `/extraction/save`.
- Backend `documents.js`:
  - POST `/`: validate `assessmentYear` via `assertSupportedAssessmentYear` when category is ITR1/ITR2; reject 400 on unsupported; only default for non-ITR categories. Stop silent slice.
  - PATCH `/:id`: same registry validation (replace regex-only check).
- Backend `extraction.js`: `/process` and `/save` read `document.assessment_year`, pass to engine (engine already uses it at extractionEngine.js:263). Add 409/400 if an ITR doc has no/unsupported AY.
- User/error cases: older-AY doc selectable; unsupported AY rejected with clear message; missing AY on ITR blocked; non-ITR unaffected; offline/timeout unchanged.
- Tests: upload with each supported AY persists it; unsupported AY → 400; ITR upload without AY → 400; extraction prompt receives stored AY (assert via injected provider).

### Phase 2 — ITR-02 Schema metadata (High)
- Extend both manifests with explicit per-form metadata: `forms[code].schemaVersion`, `forms[code].sourceUrl`, `forms[code].sourceSha256` (checksum of imported official file). Reconcile ay2026 ITR1 to V1.1, ITR2 to V1.2; ay2025 both V1.2 — verify each against the official file before tagging.
- `getFilingSchemaVersion(form, ay)` reads `manifest.forms[code].schemaVersion` instead of hard-coded `v1.2`. Update `filingWorkflow.js:199-201` consumers and `filing.js:/forms`.
- Add a manifest integrity test: schemaVersion matches the `..._Main_Vx.y.json` suffix in sourceUrl; checksum present and stable.
- Error cases: unknown form/AY throws (already); mismatch between declared version and source URL fails the integrity test (CI gate).

### Phase 3 — ITR-03 Validation (High)
- Add requiredness metadata: extend contracts (or a sibling `requiredFields` registry keyed by form+AY) marking mandatory vs optional and conditional rules (e.g., ITR2-only fields required for ITR2). Keep optional optional.
- Rewrite `validateFilingData` to: (a) type-check every top-level field via `matchesValue`/contract types; (b) enforce required + conditional-required; (c) keep nested `official_sections` checks; (d) reject unknown keys (existing). Return structured errors (field, reason).
- `formFieldRegistry`: set `required` from the new metadata (replace `required:false`).
- Decision: make `/extraction/save` + `/verify` use the same requiredness for ITR (currently null passes). Gate only on save/approve, not on draft extraction, to avoid blocking partial AI output — expose missing-required as review warnings.
- User/error cases: wrong type → 400 with field name; missing mandatory → 400 on save/approve; optional absent → ok; ITR1 gets ITR2-only fields as not-required; partial AI draft still reviewable.
- Tests: wrong-type top-level rejected; empty object rejected for ITR; optional omission ok; conditional required enforced; registry `required` flags correct.

### Phase 4 — ITR-08 purpose integrity + ITR-09 atomic reject (Medium, backend-only, low risk)
- ITR-08 `filing.js:/cases/:id/documents`: if `document.upload_purpose_code` is set and differs from requested `purposeCode`, reject 409 with guidance (or require explicit override flag). Keep linking idempotent via upsert.
- ITR-09 `filing.js:/cases/:id/reject`: replace the two writes with a single `SECURITY DEFINER` RPC `reject_filing_case(p_user_id,p_case_id,p_version_number,p_reason)` that updates version+case in one transaction with `search_path` pinned and explicit grants (mirror existing `approve_filing_data_version`). Map `40001`→409, `P0002`→404.
- Tests: mismatched purpose rejected; same purpose ok; reject updates both rows atomically (simulate second-write failure → no partial state); concurrent reject → 409.

### Phase 5 — ITR-06/ITR-07 CA workspace + field evidence (Medium, larger)
- Add `FilingCasePage` (pages/) + route in `App.tsx` map + sidebar entry gated by entitlement. Wire `createFilingCase`, `fetchFilingFields`, `saveFilingVersion`, `approveFilingVersion`, `rejectFilingCase`, `linkDocument`, `pending-documents`, export.
- ExtractionReview: render `official_sections` as a structured schedule tree (reuse `buildOfficialFieldTree`) instead of one textarea; surface per-field evidence (`field_evidence[key].page/quote`) next to each editable field; keep raw-JSON as an advanced toggle.
- Empty/loading/error/unauthorized/insufficient-credit/rate-limit states per AGENTS.md; desktop+mobile layout; no blank screens.
- Tests: Playwright for the new page (with real-ish fixtures) + unit for evidence rendering.

### Phase 6 — ITR-04 real tests (High)
- Keep current specs as UI tests but change the catch-all fallback to `route.abort()`/fail so unexpected calls fail the test.
- Add backend integration tests against a non-prod Supabase + deterministic mock AI provider: upload → extract → correct field → approve → assert `extraction_versions` + `filing_data_versions` persistence, ownership, concurrent save (40001), failed provider (no credit consumed), invalid provider JSON.
- Add a field-correction step before approval in the E2E.

### Phase 7 — Validation gate (per AGENTS.md)
- `cd services/backend && npm test`
- `cd apps/desktop && npm ci && npm run build && npm run test:e2e`
- Non-prod Supabase: representative ITR-1 + ITR-2 docs through the full flow.
- Security self-check: no secret exposure, RLS/ownership intact, atomic financial/credit ops unchanged, no prod data touched.

## Files touched (expected)
- Frontend: `Extract.tsx`, `ExtractionReview.tsx`, `App.tsx`, new `FilingCasePage.tsx`, `lib/api.ts`, `lib/assessmentYear.ts`, sidebar.
- Backend: `routes/documents.js`, `routes/extraction.js`, `routes/filing.js`, `lib/filingWorkflow.js`, `lib/extractionSchema.js`, new migration SQL for `reject_filing_case`.
- Contracts: `packages/extraction-contracts/*.json` (schema metadata + requiredness).
- Tests: backend `test/*.test.js`, `e2e/*.spec.ts`, new integration tests.
- CI: `.github/workflows/ci.yml`.

## Merge criteria
Do not merge until Phases 1-4 + 6 pass and Phase 7 evidence is green; Phase 5 can land behind a feature flag if the workspace is incomplete, but the filing APIs must not be exposed half-built.