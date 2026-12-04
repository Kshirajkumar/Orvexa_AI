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

test('extraction_pipeline_v2.sql defines tenant-scoped job queue, fencing tokens, and AWAITING_PASSWORD state', () => {
  const sqlPath = path.join(__dirname, '..', 'db', 'extraction_pipeline_v2.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /AWAITING_PASSWORD/);
  assert.match(sql, /UNIQUE\s*\(\s*firm_id\s*,\s*document_id\s*,\s*pipeline_version\s*,\s*stage\s*,\s*config_hash\s*\)/i);
  assert.match(sql, /FOR UPDATE SKIP LOCKED/i);
  assert.match(sql, /attempt_id BIGINT/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.reconciliation_jobs/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.document_password_secrets/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.claim_extraction_job\(TEXT, INTEGER\) FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.claim_extraction_job\(TEXT, INTEGER\) TO service_role/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.complete_extraction_job\(UUID, BIGINT, TEXT, TEXT, TEXT, TEXT\) FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.complete_extraction_job\(UUID, BIGINT, TEXT, TEXT, TEXT, TEXT\) TO service_role/i);
});
