const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('filing_reject_rpc.sql defines atomic reject_filing_case RPC matching approve lock order and draft guard (ITR-09)', () => {
  const rejectSql = fs.readFileSync(path.join(__dirname, '..', 'db', 'filing_reject_rpc.sql'), 'utf8');
  const workflowSql = fs.readFileSync(path.join(__dirname, '..', 'db', 'filing_workflow.sql'), 'utf8');

  assert.match(rejectSql, /CREATE OR REPLACE FUNCTION public\.reject_filing_case/i);
  assert.match(rejectSql, /SECURITY DEFINER/i);
  assert.match(rejectSql, /SET search_path = pg_catalog, public/i);
  assert.match(rejectSql, /AND status = 'draft'/i);
  assert.match(rejectSql, /USING ERRCODE = '40001'/i);
  assert.match(rejectSql, /REVOKE ALL ON FUNCTION public\.reject_filing_case\(UUID, UUID, INTEGER, TEXT\) FROM PUBLIC, anon, authenticated/i);
  assert.match(rejectSql, /GRANT EXECUTE ON FUNCTION public\.reject_filing_case\(UUID, UUID, INTEGER, TEXT\) TO service_role/i);

  // Verify lock order matches approve_filing_data_version: lock filing_cases FOR UPDATE before updating filing_data_versions
  const rejectCaseLock = rejectSql.indexOf('FROM public.filing_cases');
  const rejectVersionUpdate = rejectSql.indexOf('UPDATE public.filing_data_versions');
  assert.ok(rejectCaseLock >= 0 && rejectCaseLock < rejectVersionUpdate);

  const approveStart = workflowSql.indexOf('CREATE OR REPLACE FUNCTION public.approve_filing_data_version');
  const approveCaseLock = workflowSql.indexOf('FROM public.filing_cases', approveStart);
  const approveVersionUpdate = workflowSql.indexOf('UPDATE public.filing_data_versions', approveStart);
  assert.ok(approveCaseLock >= 0 && approveCaseLock < approveVersionUpdate);
});

test('routes/filing.js enforces upload_purpose_code consistency and passes JWT req.user.id to reject_filing_case (ITR-08, ITR-09)', () => {
  const routePath = path.join(__dirname, '..', 'routes', 'filing.js');
  const source = fs.readFileSync(routePath, 'utf8');
  assert.match(source, /PURPOSE_MISMATCH/);
  assert.match(source, /overridePurpose/);
  assert.match(source, /supabase\.rpc\('reject_filing_case',\s*\{\s*p_user_id:\s*req\.user\.id/);
});
