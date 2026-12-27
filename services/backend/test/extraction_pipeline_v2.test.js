const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('canonical_record.schema.json defines normalized bbox and provenance contract', () => {
  const schemaPath = path.join(__dirname, '..', '..', '..', 'packages', 'extraction-contracts', 'canonical_record.schema.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  assert.equal(schema.additionalProperties, false);
  for (const field of ['doc_id', 'doc_type', 'client_id', 'firm_id', 'fy', 'ay', 'field', 'value', 'raw_value', 'source', 'method', 'engine_version', 'ocr_confidence', 'map_confidence', 'validation', 'status']) {
    assert.ok(schema.required.includes(field), `Missing required field ${field}`);
  }
  assert.equal(schema.properties.source.properties.bbox.items.minimum, 0);
  assert.equal(schema.properties.source.properties.bbox.items.maximum, 1);
  assert.deepEqual(schema.properties.source.properties.page_rotation.enum, [0, 90, 180, 270]);
});

test('extraction_pipeline_v2.sql defines tenant-scoped job queue, lease-expiry retry increments, requeue, cleanup, and reconciliation retries', () => {
  const sqlPath = path.join(__dirname, '..', 'db', 'extraction_pipeline_v2.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /AWAITING_PASSWORD/);
  assert.match(sql, /UNIQUE\s*\(\s*firm_id\s*,\s*document_id\s*,\s*doc_sha256\s*,\s*pipeline_version\s*,\s*stage\s*,\s*config_hash\s*\)/i);
  assert.match(sql, /FOR UPDATE SKIP LOCKED/i);
  assert.match(sql, /attempt_id BIGINT/i);
  assert.match(sql, /v_was_expired_lease/);
  assert.match(sql, /v_next_retry_count/);
  assert.match(sql, /Worker lease expired after max retries/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.requeue_password_extraction_job/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.retry_dead_letter_extraction_job/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.cleanup_expired_document_passwords/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.sweep_expired_extraction_job_leases/i);
  const claimBody = sql.match(/CREATE OR REPLACE FUNCTION public\.claim_extraction_job\([\s\S]*?AS \$\$([\s\S]*?)\$\$;/i)?.[1] || '';
  assert.doesNotMatch(claimBody, /UPDATE public\.extraction_jobs[\s\S]{0,200}status = 'dead_letter'/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.sweep_expired_extraction_job_leases\(INTEGER\) TO service_role/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.reconciliation_jobs[\s\S]*retry_count INTEGER[\s\S]*dead_letter_reason TEXT/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.reconciliation_results[\s\S]*findings JSONB/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.claim_reconciliation_job/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.document_password_secrets/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.claim_extraction_job\(TEXT, INTEGER\) FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.claim_extraction_job\(TEXT, INTEGER\) TO service_role/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.claim_reconciliation_job\(UUID, UUID, TEXT, TEXT, INTEGER\) TO service_role/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.complete_extraction_job\(UUID, BIGINT, TEXT, TEXT, TEXT, TEXT\) FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.complete_extraction_job\(UUID, BIGINT, TEXT, TEXT, TEXT, TEXT\) TO service_role/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.requeue_password_extraction_job\(UUID, UUID\) FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.requeue_password_extraction_job\(UUID, UUID\) TO service_role/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.retry_dead_letter_extraction_job\(UUID, UUID\) FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.retry_dead_letter_extraction_job\(UUID, UUID\) TO service_role/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.cleanup_expired_document_passwords\(\) FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.cleanup_expired_document_passwords\(\) TO service_role/i);
});

test('extraction digest migration preserves historical jobs and retry route scopes to the firm', () => {
  const migration = fs.readFileSync(path.join(__dirname, '..', 'db', 'extraction_job_document_digest.sql'), 'utf8');
  const route = fs.readFileSync(path.join(__dirname, '..', 'routes', 'extraction.js'), 'utf8');
  const queue = fs.readFileSync(path.join(__dirname, '..', 'lib', 'extractionQueue.js'), 'utf8');
  assert.match(migration, /pg_get_constraintdef\(oid\) = 'UNIQUE \(firm_id, document_id, pipeline_version, stage, config_hash\)'/i);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS extraction_jobs_document_digest_key/i);
  assert.match(queue, /rpc\('enqueue_extraction_job'/);
  const enqueueMigration = fs.readFileSync(path.join(__dirname, '..', 'db', 'extraction_atomic_enqueue.sql'), 'utf8');
  assert.match(enqueueMigration, /doc_sha256 = p_doc_sha256/);
  assert.doesNotMatch(enqueueMigration, /UPDATE public\.extraction_jobs[\s\S]{0,200}doc_sha256\s*=/i);
  assert.match(route, /router\.post\('\/jobs\/:jobId\/retry'/);
  assert.match(route, /\.eq\('firm_id', req\.user\.id\)[\s\S]*retry_dead_letter_extraction_job/);
});

test('extraction_fk_indexes.sql covers advisor-reported extraction and outbox foreign keys', () => {
  const sqlPath = path.join(__dirname, '..', 'db', 'extraction_fk_indexes.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /extraction_jobs_document_id_idx/);
  assert.match(sql, /extraction_field_aliases_created_by_idx/);
  assert.match(sql, /website_email_outbox_template_key_idx/);
});

test('extraction_error_column.sql persists worker/security failure diagnostics', () => {
  const sqlPath = path.join(__dirname, '..', 'db', 'extraction_error_column.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /ALTER TABLE public\.documents_metadata/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS extraction_error TEXT/i);
});

test('extraction route checks persisted quarantine/password state updates', () => {
  const routePath = path.join(__dirname, '..', 'routes', 'extraction.js');
  const source = fs.readFileSync(routePath, 'utf8');
  assert.match(source, /workerDisposition === 'quarantined'[\s\S]*const \{ error: stateError \}/);
  assert.match(source, /workerDisposition === 'awaiting_password'[\s\S]*const \{ error: stateError \}/);
  assert.match(source, /if \(stateError\) throw stateError;/);
});

test('extraction route clears stale errors on retry and persists retryable failures', () => {
  const routePath = path.join(__dirname, '..', 'routes', 'extraction.js');
  const source = fs.readFileSync(routePath, 'utf8');
  assert.match(source, /\.update\(\{ category: docCategory, extraction_error: null \}\)/);
  assert.match(source, /pipeline_state: 'FAILED_RETRYABLE',[\s\S]*extraction_error: typeof err\.message === 'string' \? err\.message\.slice\(0, 2000\)/);
});
