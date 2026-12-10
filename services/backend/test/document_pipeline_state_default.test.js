const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('document metadata RPC applies pipeline_state default when JSON omits it', () => {
  const migrationPath = path.join(__dirname, '..', 'db', 'archive', 'fix_document_pipeline_state_default.sql');
  const migration = fs.readFileSync(migrationPath, 'utf8');

  assert.match(migration, /document_row\.pipeline_state\s*:=\s*COALESCE\(document_row\.pipeline_state,\s*'RECEIVED'\)/i);
  assert.match(migration, /document_row\.pipeline_state[\s\S]*INSERT INTO public\.documents_metadata[\s\S]*SELECT \(document_row\)\.\*/i);
});
