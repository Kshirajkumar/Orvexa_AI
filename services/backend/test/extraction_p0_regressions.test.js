const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const routeSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'extraction.js'), 'utf8');
const desktopApiSource = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'apps', 'desktop', 'src', 'lib', 'api.ts'), 'utf8');
const openRouterSource = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'apps', 'desktop', 'src', 'lib', 'openRouter.ts'), 'utf8');
const storageSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'documentStorage.js'), 'utf8');
const baseSql = fs.readFileSync(path.join(__dirname, '..', 'db', 'extraction_versioning.sql'), 'utf8');
const deterministicVersionSql = fs.readFileSync(path.join(__dirname, '..', 'db', 'extraction_version_kind_deterministic.sql'), 'utf8');
const repairSql = fs.readFileSync(path.join(__dirname, '..', 'db', 'extraction_versioning_digest_fix.sql'), 'utf8');
const clientDeletionRelationshipsSql = fs.readFileSync(path.join(__dirname, '..', 'db', 'client_deletion_relationships.sql'), 'utf8');
const runsSql = fs.readFileSync(path.join(__dirname, '..', 'db', 'extraction_runs.sql'), 'utf8');
const runtimeHardeningSql = fs.readFileSync(path.join(__dirname, '..', 'db', 'extraction_runtime_hardening.sql'), 'utf8');
const passwordRetrySql = fs.readFileSync(path.join(__dirname, '..', 'db', 'extraction_review_password_retry.sql'), 'utf8');
const writeLockdownSql = fs.readFileSync(path.join(__dirname, '..', 'db', 'extraction_runtime_hardening.sql'), 'utf8');

test('version hashing explicitly qualifies pgcrypto digest and preserves UTF-8 input', () => {
  for (const sql of [baseSql, repairSql]) {
    assert.match(sql, /CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions/);
    assert.match(sql, /extensions\.digest\(convert_to\(p_data::text, 'UTF8'\), 'sha256'\)/);
    assert.doesNotMatch(sql, /encode\(digest\(p_data::text, 'sha256'\), 'hex'\)/);
  }
});

test('client deletion cascades document file activity and future client relationships', () => {
  assert.match(baseSql, /client_id uuid REFERENCES public\.clients\(id\) ON DELETE CASCADE/);
  assert.match(clientDeletionRelationshipsSql, /c\.confrelid = 'public\.clients'::regclass/);
  assert.match(clientDeletionRelationshipsSql, /REFERENCES public\.clients \(%s\) ON DELETE CASCADE/);
});

test('document delete audit skips rows whose client is being cascaded', () => {
  assert.match(baseSql, /IF OLD\.client_id IS NULL OR NOT EXISTS/);
  assert.match(baseSql, /SELECT 1 FROM public\.clients WHERE id = OLD\.client_id/);
});

test('extraction failure status is scoped to the verified document client', () => {
  assert.match(routeSource, /if \(extractionClaimed && ownedDocument && supabase && !extractionCancelled\)/);
  assert.match(routeSource, /\.eq\('id', ownedDocument\.id\)\s*\.eq\('client_id', ownedDocument\.client_id\)/);
  assert.doesNotMatch(routeSource, /\.update\(\{ extraction_status: 'extraction_failed',[\s\S]{0,220}\.eq\('id', documentId\);/);
});

test('successful extraction saves versions through the server-owned worker and provider paths', () => {
  assert.doesNotMatch(routeSource, /doc\.category === 'GST' \? null : await saveExtractionVersion/);
  assert.doesNotMatch(routeSource, /document\.category === 'GST' \? null : await saveExtractionVersion/);
  assert.match(routeSource, /const docCategory = category \|\| doc\.category \|\| 'General'/);
  assert.match(routeSource, /versionKind: 'deterministic'/);
  assert.match(routeSource, /processDocumentExtraction/);
  assert.match(routeSource, /openrouter_local/);
});

test('local OpenRouter is selected only when a desktop key exists and never sent to the backend', () => {
  assert.match(desktopApiSource, /resolveAiProvider\(\): Promise<'local' \| 'backend'>/);
  assert.match(desktopApiSource, /return await hasOpenRouterApiKey\(\) \? 'local' : 'backend'/);
  assert.match(desktopApiSource, /getSelectedOpenRouterModel\(\) \|\| undefined/);
  assert.match(desktopApiSource, /if \(!localApiKey\) \{\s*return runBackendDocumentExtraction/);
  assert.match(desktopApiSource, /preferLocalOpenRouter: true/);
  assert.match(routeSource, /if \(!isGeminiDocumentProcessingApproved\(\)\)/);
  assert.match(routeSource, /const geminiConfig = await getGeminiConfig\(req\.user\.id\)/);
  assert.match(desktopApiSource, /extractDocumentWithOpenRouter\(\{[\s\S]{0,180}apiKey: localApiKey/);
  assert.match(desktopApiSource, /JSON\.stringify\(\{\s*documentId,\s*category,\s*extractionRunId:\s*runId,\s*\.\.\.providerResult/s);
  assert.doesNotMatch(desktopApiSource, /JSON\.stringify\(\{[^}]*localApiKey/s);
  assert.match(openRouterSource, /Authorization: `Bearer \$\{apiKey\}`/);
  assert.match(openRouterSource, /store: false/);
});

test('local provider result is owner-bound, schema-validated, and usage cost remains unknown', () => {
  assert.match(routeSource, /router\.post\('\/local-provider-result'/);
  assert.match(routeSource, /getOwnedClientIds\(req\.user\.id\)/);
  assert.match(routeSource, /parseAndValidateExtractionOutput\(rawText, category, fieldAliases\)/);
  assert.match(routeSource, /run\.provider !== 'openrouter_local'/);
  assert.match(routeSource, /costSource: 'unknown'/);
  assert.match(routeSource, /usage_source: 'client_reported'/);
  assert.match(routeSource, /pipeline_state: 'FAILED_RETRYABLE'/);
  assert.match(routeSource, /'awaiting_local_provider', 'extraction_failed'/);
  assert.match(routeSource, /LOCAL_OPENROUTER_MODEL_REQUIRED/);
});

test('deterministic extraction version kind is permitted on fresh and upgraded databases', () => {
  assert.match(baseSql, /version_kind text NOT NULL CHECK \(version_kind IN \('ai', 'ai_rerun', 'deterministic', 'edit', 'restore'\)\)/);
  assert.match(deterministicVersionSql, /DROP CONSTRAINT IF EXISTS extraction_versions_version_kind_check/);
  assert.match(deterministicVersionSql, /'ai', 'ai_rerun', 'deterministic', 'edit', 'restore'/);
});

test('extraction history and restore stay separate from physical file versions', () => {
  assert.match(routeSource, /GET \/api\/v1\/extraction\/versions/);
  assert.match(routeSource, /router\.get\('\/versions\/:documentId\/compare'/);
  assert.match(routeSource, /router\.post\('\/versions\/:documentId\/restore'/);
  assert.match(routeSource, /restore_extraction_version/);
  assert.match(baseSql, /source_data jsonb/);
  assert.match(baseSql, /CREATE OR REPLACE FUNCTION public\.restore_extraction_version/);
  assert.match(repairSql, /CREATE OR REPLACE FUNCTION public\.restore_extraction_version/);
});

test('provider attempts have durable run metadata and usage provenance', () => {
  assert.match(routeSource, /startExtractionRun/);
  assert.match(routeSource, /finishExtractionRun/);
  assert.match(routeSource, /usage_source: 'provider_response'/);
  assert.match(routeSource, /usage_source: 'client_reported'/);
  assert.match(runsSql, /CREATE TABLE IF NOT EXISTS public\.extraction_runs/);
  assert.match(runsSql, /ALTER TABLE public\.ai_usage_log/);
  assert.match(repairSql, /NULLIF\(p_data->>'extraction_run_id', ''\)::uuid/);
});

test('corrected-data approval uses one database transaction boundary', () => {
  const documentsSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'documents.js'), 'utf8');
  assert.match(documentsSource, /approve_extraction_data/);
  assert.doesNotMatch(documentsSource, /correctedData[\s\S]{0,500}\.from\('documents_metadata'\)[\s\S]{0,250}\.update\(\{ extracted_data/);
  for (const sql of [baseSql, repairSql]) {
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.approve_extraction_data/);
    assert.match(sql, /SET extracted_data = p_envelope->'source_data'/);
    assert.match(sql, /approved_extraction_version = version_row\.version_number/);
  }
});

test('Gemini extraction delegates timeout cleanup to the shared provider helper', () => {
  assert.match(routeSource, /fetchWithRetry\(/);
  assert.doesNotMatch(routeSource, /clearTimeout\(timeout\)/);
});

test('unsupported MIME types are rejected before a durable extraction run starts', () => {
  const processRoute = routeSource.indexOf('async function processExtractionRequest');
  const mimeCheck = routeSource.indexOf('ALLOWED_EXTRACTION_MIMES', processRoute);
  const runStart = routeSource.indexOf('extractionRunId = await startExtractionRun', processRoute);
  assert.ok(mimeCheck >= 0 && mimeCheck < runStart);
});

test('exact processed-file duplicate guard runs before category/provider work', () => {
  const duplicateCheck = routeSource.indexOf("code: 'DUPLICATE_DOCUMENT'");
  const categoryCheck = routeSource.indexOf('const docCategory = category || doc.category');
  const providerLookup = routeSource.indexOf('getGeminiConfig(req.user.id)');
  assert.ok(duplicateCheck >= 0 && duplicateCheck < categoryCheck && duplicateCheck < providerLookup);
  assert.match(routeSource, /\.eq\('file_sha256', doc\.file_sha256\)/);
  assert.match(routeSource, /\.eq\('client_id', doc\.client_id\)/);
});

test('extraction uses an atomic owner-scoped claim with stale-lease recovery', () => {
  assert.match(routeSource, /supabase\.rpc\('claim_document_extraction'/);
  assert.match(routeSource, /code: 'EXTRACTION_IN_PROGRESS'/);
  assert.match(runtimeHardeningSql, /CREATE OR REPLACE FUNCTION public\.claim_document_extraction/);
  assert.match(runtimeHardeningSql, /d\.updated_at <= now\(\) - make_interval/);
  assert.match(runtimeHardeningSql, /GRANT EXECUTE ON FUNCTION public\.claim_document_extraction[\s\S]*TO service_role/);
  assert.doesNotMatch(runtimeHardeningSql, /GRANT EXECUTE ON FUNCTION public\.claim_document_extraction[\s\S]*TO authenticated/);
});

test('async extraction uses the durable queue and exposes owner-scoped job status', () => {
  assert.match(routeSource, /EXTRACTION_ASYNC_ENABLED/);
  assert.match(routeSource, /enqueueExtractionJob/);
  assert.match(routeSource, /router\.get\('\/jobs\/:jobId'/);
  assert.match(routeSource, /router\.post\('\/jobs\/:jobId\/retry'/);
  assert.match(routeSource, /\.eq\('firm_id', req\.user\.id\)/);
});

test('production document reads fail closed and extraction costs are never presented as known without rates', () => {
  const documentsSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'documents.js'), 'utf8');
  assert.match(documentsSource, /process\.env\.NODE_ENV === 'production'[\s\S]{0,180}status\(503\)/);
  assert.match(routeSource, /costsAreKnown[\s\S]*cost_source === 'configured_rate'/);
  assert.match(routeSource, /totalCostUSD: totalCost/);
  assert.match(runtimeHardeningSql, /ADD COLUMN IF NOT EXISTS cost_source text NOT NULL DEFAULT 'unknown'/);
});

test('durable review queue supports password retry and restricts status transitions', () => {
  assert.match(passwordRetrySql, /'awaiting_password'/);
  assert.match(passwordRetrySql, /item_row\.status = 'awaiting_password' AND p_status IN \('queued', 'cancelled'\)/);
  assert.match(passwordRetrySql, /TO service_role/);
  assert.match(passwordRetrySql, /IF p_status IS NULL OR p_status NOT IN/);
  assert.match(routeSource, /'awaiting_password'/);
});

test('document metadata writes are server-only after the forward migration', () => {
  assert.match(writeLockdownSql, /REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER\s+ON TABLE public\.documents_metadata FROM PUBLIC, anon, authenticated/);
  assert.match(writeLockdownSql, /DROP POLICY IF EXISTS documents_insert_own/);
  assert.match(writeLockdownSql, /DROP POLICY IF EXISTS documents_delete_own/);
});

test('deterministic and provider outputs receive category completeness checks', () => {
  assert.match(routeSource, /getExtractionProfileCoverage\(mapped\.extractedData, docCategory\)/);
  assert.match(routeSource, /REQUIRED_FIELDS_MISSING/);
  const engineSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'extractionEngine.js'), 'utf8');
  assert.match(engineSource, /getExtractionProfileCoverage\((?:extractedData|finalData), docCategory\)/);
  assert.match(engineSource, /REQUIRED_FIELDS_MISSING/);
});

test('verification requires an existing extraction result', () => {
  const documentsSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'documents.js'), 'utf8');
  assert.match(documentsSource, /no saved extraction to verify/);
  assert.match(documentsSource, /current_extraction_version/);
});

test('extraction downloads the source from its private bucket and object key', () => {
  assert.match(routeSource, /downloadDocument\(doc\.storage_bucket,\s*doc\.storage_object_path\)/);
});

test('reviewed JSON storage permits the database-required Verified status', () => {
  assert.match(storageSource, /!?\[?'Extracted',\s*'Generated',\s*'Verified'\]?/);
});

test('deterministic extraction remains explicitly in the human-review state', () => {
  assert.match(routeSource, /pipeline_state:\s*'NEEDS_REVIEW'/);
  assert.match(routeSource, /extraction_status:\s*'needs_review'/);
});
