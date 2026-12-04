const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('filing_reject_rpc.sql defines atomic reject_filing_case RPC with strict grants (ITR-09)', () => {
  const sqlPath = path.join(__dirname, '..', 'db', 'filing_reject_rpc.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.reject_filing_case/i);
  assert.match(sql, /SECURITY DEFINER/i);
  assert.match(sql, /SET search_path = pg_catalog, public/i);
  assert.match(sql, /FOR UPDATE/i);
  assert.match(sql, /UPDATE public\.filing_data_versions/i);
  assert.match(sql, /UPDATE public\.filing_cases/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.reject_filing_case\(UUID, UUID, INTEGER, TEXT\) FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.reject_filing_case\(UUID, UUID, INTEGER, TEXT\) TO service_role/i);
});

test('routes/filing.js enforces upload_purpose_code consistency and uses reject_filing_case RPC (ITR-08, ITR-09)', () => {
  const routePath = path.join(__dirname, '..', 'routes', 'filing.js');
  const source = fs.readFileSync(routePath, 'utf8');
  assert.match(source, /PURPOSE_MISMATCH/);
  assert.match(source, /overridePurpose/);
  assert.match(source, /supabase\.rpc\('reject_filing_case'/);
});
