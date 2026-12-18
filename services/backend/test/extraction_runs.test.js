const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startExtractionRun, finishExtractionRun } = require('../lib/extractionRuns');

test('deterministic extraction runs are durably started and finished', async () => {
  let inserted;
  let updated;
  const supabaseClient = {
    from(table) {
      assert.equal(table, 'extraction_runs');
      return {
        insert(rows) {
          inserted = rows[0];
          return { select: () => ({ single: async () => ({ data: { id: 'run-1' }, error: null }) }) };
        },
        update(row) {
          updated = row;
          return { eq: async (_key, value) => {
            assert.equal(value, 'run-1');
            return { error: null };
          } };
        },
      };
    },
  };
  const runId = await startExtractionRun({
    userId: 'user-1',
    document: { id: 'doc-1', client_id: 'client-1' },
    provider: 'deterministic_worker',
    model: 'orvexa-python-worker',
    schemaVersion: 'gst-v1',
    supabaseClient,
  });
  assert.equal(runId, 'run-1');
  assert.equal(inserted.provider, 'deterministic_worker');
  assert.equal(inserted.status, 'processing');
  assert.equal(await finishExtractionRun(runId, { status: 'succeeded', durationMs: 25, supabaseClient }), true);
  assert.equal(updated.status, 'succeeded');
  assert.equal(updated.duration_ms, 25);
});

test('deterministic run provider is allowed by the additive schema migration and route instruments the worker', () => {
  const migration = fs.readFileSync(path.join(__dirname, '../db/extraction_runs_deterministic_provider.sql'), 'utf8');
  const route = fs.readFileSync(path.join(__dirname, '../routes/extraction.js'), 'utf8');
  assert.match(migration, /'deterministic_worker'/);
  assert.match(route, /provider: 'deterministic_worker'/);
  assert.match(route, /finishExtractionRun\(deterministicRunId/);
});
