# ORVEXA Extraction Engine Audit and Production Remediation Plan

**Audit baseline:** `hybrid-ocr` branch  
**Scope:** extraction backend, Python worker, OCR, Node bridge, provider fallback, hybrid orchestration, database queue design, desktop review flow, tests, deployment, and shared contracts  
**Status:** implementation roadmap; no production-readiness claim

## Executive conclusion

ORVEXA has a strong extraction prototype and several valuable safety foundations: private document storage, isolated worker execution, deterministic readers, strict provider-output validation, durable extraction-version records, ownership checks, review-state handling, and provider approval gates.

It is not yet production-ready for real client documents. The central architectural gap is that the running system is deterministic extraction with provider fallback, not the intended deterministic OCR + AI + field-level hybrid fusion engine. Deterministic values can be discarded or silently overwritten, reconciliation is not part of the live path, and the durable extraction queue exists in SQL but is not the execution model used by the HTTP route.

The correct strategy is incremental: retain the current security and storage boundaries, stabilize the worker, improve deterministic extraction, introduce evidence-backed candidate fusion, activate durable jobs, integrate reconciliation, and release only after field-level accuracy is measured on a labelled document set.

## Verified current status

- Backend Node tests: **218 passing, 2 failing** in the audited local environment.
- The two backend failures are worker-bridge tests caused by the absence of a usable Python interpreter and installed worker dependencies on that machine.
- Python tests and compilation could not run because `python`/`py` was unavailable on the audited machine.
- The desktop TypeScript/Vite production build succeeds.
- The Dockerfile installs Python, Tesseract, and the worker requirements, but local setup and CI do not reliably exercise that environment.
- The Python worker is deterministic-only in production. `llm_mapper.py` exists and is tested, but is not connected to the CLI path.
- The database contains durable extraction-job tables and lease/retry concepts, but the live extraction route still performs synchronous processing.
- No live Supabase migration, real provider call, or production deployment was verified in this audit.
- No code or database files were changed as part of the audit reports.

## Intended versus implemented workflow

### Intended architecture

```text
File identification
    -> security validation
    -> document classification
    -> deterministic extraction / OCR
    -> AI extraction
    -> field-level candidate fusion
    -> validation and confidence scoring
    -> human review
    -> approval and export
```

### Current implementation

```text
Upload
    -> Node downloads the private file
    -> Python deterministic worker
    -> desktop OpenRouter challenge or optional Gemini fallback
    -> one saved extraction result
    -> human review
```

The current path has useful fallback behavior, but it does not retain and compare deterministic, OCR, and AI candidates field by field. A provider result can therefore become the effective result without a transparent fusion decision.

## Findings and required remediation

### Critical findings

#### 1. Worker execution is not reproducible across environments

The backend depends on a Python interpreter, Python packages, and the native Tesseract executable. The audited local environment had none of the required Python runtime available, causing worker-bridge failures.

Relevant files:

- [`pythonExtractionBridge.js`](../../../services/backend/lib/pythonExtractionBridge.js)
- [`Dockerfile`](../../../services/backend/Dockerfile)
- [`python_extraction_bridge.test.js`](../../../services/backend/test/python_extraction_bridge.test.js)

Required remediation:

- Add a documented Windows worker bootstrap using `services/backend/extraction-worker/.venv/Scripts/python.exe`.
- Add `npm run extraction:doctor` to validate Python, Pillow, PDF libraries, Excel libraries, `pytesseract`, and Tesseract.
- Add Python test and compilation jobs to CI.
- Add Docker smoke tests for synthetic AIS JSON, PDF, image, and worker failure cases.
- Keep the backend readiness endpoint dependent on the complete worker toolchain.

#### 2. Aadhaar detection can be bypassed

Classification currently relies on the filename and available text. Generic-named images have no text sample before OCR, and garbled PDFs can suppress the text used for classification. Such documents can pass intake and reach provider fallback.

Required remediation:

- Run OCR/content inspection on every image and scanned PDF before provider calls.
- Re-run classification after OCR.
- Fail closed when content cannot be verified and policy requires content inspection.
- Persist a quarantine reason and prevent any provider call for quarantined content.

#### 3. There is no true field-level hybrid fusion

The current orchestration chooses deterministic extraction or provider fallback. It does not preserve competing candidates, compare evidence, or explain selection. Deterministic output can be bypassed when the provider path runs.

Required remediation:

- Save deterministic output before any provider request.
- Store deterministic, OCR, and AI values as candidates rather than overwriting one result.
- Normalize equivalent values before comparison.
- Prefer deterministic values for regulated identifiers and validated table totals.
- Accept AI values only with source evidence and schema validation.
- Represent distinct values as `CONFLICT`; never silently choose one.
- Preserve the candidate set and selection explanation for review.

#### 4. OCR is a narrow regex extractor, not yet a document engine

The current OCR path supports a small field set and lacks robust layout, table, line-item, reading-order, orientation, multilingual, and low-confidence reprocessing behavior. It cannot reliably cover the planned Form 16, ITR, bank, invoice, notice, and capital-gains document families.

Required remediation:

- Introduce an OCR provider interface.
- Keep Tesseract as a fallback.
- Benchmark and integrate PaddleOCR for detection, recognition, orientation, layout, and table extraction where it improves measured accuracy.
- Store OCR text, word boxes, confidence, page rotation, and preprocessing metadata as evidence artifacts.
- Add table-first extraction for structured forms and statements.

#### 5. Durable extraction jobs are not the live execution model

The database defines extraction jobs, leases, retries, fencing, and reconciliation jobs, but the HTTP route performs download, worker execution, provider calls, and persistence synchronously.

Required remediation:

- Enqueue extraction and return a job/run identifier.
- Let a worker claim and process jobs using leases and fencing tokens.
- Persist stage transitions and retryability.
- Make each stage idempotent and resumable.
- Keep synchronous execution only as a controlled development/test mode.

#### 6. Cross-document reconciliation is dormant

The Python reconciler contains PAN, name, date, balance, Form 16, AIS, interest, and capital-gains checks, but it is not wired into the production extraction path. Database reconciliation-job structures are similarly unused by the live route.

Required remediation:

- Run reconciliation after all relevant client/FY documents are available.
- Persist findings with severity and source references.
- Align inconsistent field names such as `tds_total`, `total_tds`, and `tds_deducted_total` through one registry.
- Deduplicate interest sources by institution and period.
- Treat multiple AIS documents as explicit conflicts.

### High-priority correctness and reliability findings

#### 7. Excel dates can crash worker serialization

`openpyxl` can return `datetime` objects. The CLI serializes results without a general fallback handler, so an otherwise valid XLSX can exit with a JSON serialization error.

Required remediation:

- Normalize dates to ISO strings and numeric values to JSON-safe numbers during extraction.
- Preserve formula and cached-value diagnostics.
- Add a final JSON-safe serializer as a backstop.
- Add a real dated XLSX regression fixture through the Node bridge.

#### 8. Repeated fields use silent last-write-wins

Repeated values such as page-level closing balances are assigned into a single object property. The last page can overwrite an earlier value with no conflict or warning.

Required remediation:

- Group candidates by canonical field.
- Retain all distinct values and source locations.
- Emit `CONFLICT` when values disagree.
- Select only when an explicit deterministic rule proves the values equivalent or the document profile defines a safe aggregation.

#### 9. Amount patterns can capture adjacent numbers

Amount regexes allow whitespace inside numeric captures. A label followed by two adjacent amounts can be interpreted as one large number.

Required remediation:

- Use bounded Indian-number patterns with controlled spaces.
- Reject captures containing multiple independent numeric groups.
- Add tests for commas, lakh/crore grouping, decimals, parentheses, `CR`, `DR`, `Rs`, `INR`, and the rupee symbol.

#### 10. Unicode currency handling must be corrected

Some extraction patterns contain encoding-corrupted currency literals. This can prevent real rupee symbols from matching.

Required remediation:

- Use explicit Unicode escapes or verified UTF-8 source literals.
- Add tests covering `₹`, `Rs`, and `INR` across digital PDF, OCR, and normalization paths.

#### 11. Worker failures lack a structured error envelope

Security-gate failures are structured, but parser, OCR, dependency, and extraction exceptions can terminate the process or become generic bridge errors.

Required remediation:

Return a consistent worker result such as:

```json
{
  "pipeline_state": "FAILED_RETRYABLE",
  "doc_id": "...",
  "error": {
    "code": "OCR_FAILED",
    "message": "OCR could not render page 3",
    "retryable": true
  },
  "records": []
}
```

Use explicit codes including `WORKER_DEPENDENCY_MISSING`, `UNSUPPORTED_FORMAT`, `INVALID_DOCUMENT`, `OCR_FAILED`, `PDF_PARSE_FAILED`, `TABULAR_PARSE_FAILED`, and `TEMPORARY_ENGINE_FAILURE`. Keep tracebacks in sanitized server logs only.

#### 12. Category mapping is incomplete

The Node-to-Python mapping does not explicitly preserve every category exposed by the desktop flow, including GST/invoice, salary slip, interest certificate, broker capital gains, and mutual-fund CAS.

Required remediation:

- Create one canonical category/document registry shared or validated across frontend, Node, Python, contracts, and database profiles.
- CI must fail when a user-facing category has no extraction profile or deterministic mapping.

#### 13. Provider fallback has retry and truncation risks

Gemini POST requests use retry behavior that can duplicate paid processing after client-side timeouts. The provider response path does not sufficiently handle truncation or inspect `finishReason`.

Required remediation:

- Do not retry non-idempotent provider POSTs without an idempotency strategy.
- Detect truncation and invalid JSON explicitly.
- Chunk long documents or use a continuation strategy.
- Pin and verify a current provider model.
- Record provider, model, prompt version, schema version, request ID, usage, and cost provenance.

#### 14. OCR and PDF resource handling needs limits

Risks include loading too many rendered pages into memory, missing page rotation, weak page-count estimation, no image pixel cap, and no per-page cancellation or resource budget.

Required remediation:

- Stream pages instead of retaining all images.
- Read and apply PDF rotation consistently.
- Confirm page count with a bounded parser open.
- Enforce decoded image-pixel, CPU, memory, and per-page time limits.
- Kill the complete worker process tree on timeout.

#### 15. Empty results are reported as `EXTRACTED`

The worker can report `EXTRACTED` with no records. Node compensates in some paths, but the state is misleading and weakens observability.

Required remediation:

Use distinct states such as:

```text
CLASSIFIED
DETERMINISTIC_EXTRACTED
DETERMINISTIC_EMPTY
NEEDS_AI
OCR_FAILED
NEEDS_REVIEW
QUARANTINED
AWAITING_PASSWORD
```

Reserve `EXTRACTED` for at least one valid contract-compatible candidate.

### Medium-priority security, deployment, and product findings

- ClamAV support is present, but the production image does not install it and deployment configuration does not explicitly enable required scanning. Install it, enable fail-closed mode, and verify scanner health.
- The security gate should add parser-confirmed PDF page counts, image pixel limits, decompression-ratio controls, CPU/memory budgets, and cancellation.
- Database migrations are fragmented across many imperative SQL files. Consolidate or add a versioned migration runner and staging verification for tables, columns, functions, grants, RLS, indexes, and constraints.
- Deployments should use the production branch, run the container as non-root, pin base-image dependencies, and declare deployment configuration explicitly.
- Per-firm provider consent and document-redaction policy should replace a single global approval flag before broad third-party processing.
- The desktop review flow should show extraction method, evidence, conflicts, OCR quality, missing fields, provider used, and structured warning severity rather than flattening warnings into strings.

## Target production architecture

### Responsibility boundaries

```text
Python worker:
  security, MIME identification, classification, deterministic readers, OCR evidence

Node/provider layer:
  job orchestration, provider calls, persistence, provider telemetry

Fusion layer:
  candidate normalization, validation, agreement, conflict detection, selection

Review layer:
  evidence, conflicts, warnings, corrections, approval, export
```

The Python worker must not receive backend provider secrets. External AI should remain behind the Node/provider boundary unless the product deliberately changes that security model.

### Candidate contract

Every extracted field should support:

```json
{
  "field": "grand_total",
  "candidates": [
    {
      "value": 125000,
      "method": "pdf_text",
      "confidence": 0.91,
      "source": {
        "page": 1,
        "quote": "Grand Total ₹1,25,000"
      },
      "validation": "pass"
    }
  ],
  "selected": {
    "value": 125000,
    "reason": "deterministic and AI candidates agree"
  },
  "status": "accepted"
}
```

Selection rules:

- Normalize before comparison.
- Prefer deterministic candidates for regulated identifiers and validated totals.
- Accept AI-only values only with document evidence and schema validation.
- Preserve all candidates when values differ.
- Mark unresolved disagreement as `CONFLICT` and block automatic approval.
- Never silently replace a previously accepted deterministic value.

## Phased implementation roadmap

### Phase 0 — Guardrails and reproducibility

- Add reproducible Windows worker setup and `extraction:doctor`.
- Add CI for Node tests, Python tests, Python compilation, desktop build, Docker build, readiness, and worker smoke fixtures.
- Add regression fixtures for Aadhaar images, dated XLSX, multi-page conflicts, malformed PDFs, adjacent amounts, rotated pages, and disguised files.
- Capture a baseline before code changes.

**Exit gate:** every existing test suite runs in a documented environment, and each P0 issue has a failing regression test.

### Phase 1 — Intake and worker reliability

- OCR images/scanned PDFs before Aadhaar classification and reclassify afterward.
- Add structured top-level worker errors and retryability.
- Normalize Excel dates, decimals, formulas, duplicate headers, and empty values.
- Add safe JSON serialization.
- Add parser-confirmed PDF limits, image pixel limits, streaming OCR, process-tree cleanup, and consistent password handling.
- Install and require ClamAV in production.

**Exit gate:** worker failures never produce partial JSON, unsafe files never reach a provider, and all state transitions are diagnosable.

### Phase 2 — Deterministic extraction correctness

- Replace substring classifier matches with token-boundary and multi-signal classification.
- Correct currency encoding and amount parsing.
- Replace first-substring OCR bounding boxes with token-position matching.
- Add table-first digital PDF extraction.
- Preserve page, quote, bbox, rotation, method, and validation evidence.
- Use explicit empty, failed, and extracted states.

**Exit gate:** deterministic extraction produces no known silent numeric corruption and every accepted field has inspectable evidence.

### Phase 3 — Field-level hybrid fusion

- Implement the candidate contract and fusion engine.
- Persist deterministic output before provider calls.
- Store AI output separately, then merge by field.
- Apply field-specific precedence and conflict rules.
- Expose candidate provenance and selection explanations in the review model.

**Exit gate:** provider fallback cannot destroy deterministic data, and all disagreements are review-visible.

### Phase 4 — Provider safety and cost control

- Remove unsafe retries for non-idempotent provider POSTs.
- Detect truncation and invalid provider output.
- Chunk long documents.
- Make timeouts configurable by document size/page count.
- Pin a verified current model and persist complete provider metadata.

**Exit gate:** provider timeouts, rate limits, truncation, and failures are safe, diagnosable, and do not silently double-bill or lose data.

### Phase 5 — Reconciliation and shared contracts

- Wire client/FY reconciliation into the live flow or explicitly remove dormant code.
- Align all canonical field names through one registry.
- Add institution/period deduplication and AIS conflict handling.
- Replace synthetic AIS evidence with JSON Pointer evidence.
- Centralize prompts, thresholds, extraction rules, Form 16 calculations, categories, and assessment-year validation.

**Exit gate:** reconciliation is live, tested, evidence-backed, and either complete or intentionally excluded from the production contract.

### Phase 6 — Asynchronous jobs, privacy, and deployment

- Activate the existing durable queue with leases, fencing, retries, dead-letter states, and resumability.
- Move long-running extraction out of the request lifecycle.
- Add per-firm consent and redaction policy.
- Consolidate/version database migrations and verify them in staging.
- Deploy from the production branch, run non-root, pin dependencies, and declare all required environment configuration.

**Exit gate:** staging passes migration, ownership, RLS, queue, health, extraction, and security verification.

### Phase 7 — Accuracy benchmark and release decision

Build a labelled benchmark of 100–200 anonymized documents covering Form 16, ITR, AIS/TIS, bank statements, interest certificates, capital gains, invoices, notices, scans, rotated PDFs, password-protected PDFs, and adversarial files.

Measure per document type:

- field precision and recall
- exact numeric and date accuracy
- conflict detection rate
- evidence coverage
- OCR quality
- p95 latency
- memory and CPU use
- provider cost
- manual-review rate
- retry and failure rate

Compare Tesseract, PaddleOCR, and one cloud OCR provider before selecting the long-term OCR stack.

**Exit gate:** release approval is based on field-level accuracy and safety thresholds, not merely successful job completion.

## Testing and acceptance plan

### Worker and bridge tests

- Valid AIS/TIS JSON.
- Dated XLSX through the real CLI and Node bridge.
- Generic-named Aadhaar image.
- Garbled-font Aadhaar PDF.
- Clean and malicious files.
- Macro-enabled and legacy Office files.
- Ambiguous CSV delimiters.
- OCR failure, missing dependency, password PDF, and timeout.
- Structured error JSON with retryability.
- Multi-page duplicate fields and conflict evidence.

### Extraction and fusion tests

- Deterministic-only complete result.
- Deterministic partial result plus AI completion.
- Deterministic/AI agreement.
- Deterministic/AI conflict.
- Missing AI evidence.
- Invalid AI normalization.
- Arithmetic inconsistency.
- Provider truncation and rate limiting.
- No deterministic data loss when fallback runs.

### API, queue, and database tests

- Idempotent enqueue and retry.
- Stale lease recovery and fencing.
- Duplicate concurrent requests.
- Ownership and cross-tenant isolation.
- Migration presence and function-signature verification.
- RLS and service-role grant checks.
- Failed provider does not incorrectly consume credits or finalize extraction.

### Frontend review tests

- Loading, empty, success, timeout, unauthorized, rate-limited, and provider-error states.
- Password retry.
- Quarantine and manual-review states.
- Per-field evidence and extraction method.
- Candidate conflict display and correction flow.
- Structured warning severity.
- Approval blocked by unresolved conflicts.

## Recommended execution order

1. Establish the worker environment and CI baseline.
2. Add regression fixtures before fixes.
3. Close intake, serialization, error-envelope, and security P0 issues.
4. Correct deterministic extraction and evidence handling.
5. Implement candidate storage and field-level fusion.
6. Harden providers and activate durable asynchronous jobs.
7. Integrate reconciliation and shared contracts.
8. Verify migrations and deployment in staging.
9. Run the labelled accuracy benchmark.
10. Make the production release decision from measured results.

## Assumptions and non-goals

- The `hybrid-ocr` branch is the implementation baseline.
- This document does not claim that staging migrations, live providers, or production deployment have been verified.
- PaddleOCR is a recommendation subject to benchmark results, not an unconditional dependency decision.
- Existing private storage, worker secret isolation, ownership checks, review flow, and extraction-version architecture should be preserved unless a measured replacement is safer.
- The implementation should not weaken quarantine, provider-consent, ownership, or review controls to make tests pass.
- Production readiness requires evidence-backed field-level metrics and successful staging verification.

## Final recommendation

Do not rewrite the engine wholesale. Keep the current deterministic parsers and security boundary, then build the missing production layers around them:

1. Make the worker reproducibly installable and runnable.
2. Prevent intake bypasses and worker crashes.
3. Expand OCR behind a provider interface.
4. Implement evidence-backed field-level candidate fusion.
5. Activate the durable job queue.
6. Integrate cross-document reconciliation.
7. Consolidate contracts and migrations.
8. Expose conflicts and provenance in review.
9. Release only after golden-document accuracy and safety gates pass.
