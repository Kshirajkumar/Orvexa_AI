const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://extraction-routes-tests.supabase.co';
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || 'sb_secret_extraction_routes_test_key';

const database = require('../db/supabase');
const extractionRouter = require('../routes/extraction');

test('retired client-generated save endpoint is completely removed', async (t) => {
  const app = express();
  app.use(express.json());
  app.use('/extraction', extractionRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => new Promise((resolve) => server.close(resolve)));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/extraction/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ documentId: 'not-a-document', extractedData: { total: 999 } }),
  });

  assert.equal(response.status, 404);
});

test('document cancellation route calls the ownership-checking cancellation RPC', () => {
  const routeSource = fs.readFileSync(path.join(__dirname, '../routes/extraction.js'), 'utf8');
  assert.match(routeSource, /router\.post\('\/cancel'/);
  assert.match(routeSource, /cancel_document_extraction/);
  assert.match(routeSource, /p_user_id: req\.user\.id/);
});

test('synchronous extraction reconciles after persisted review results without duplicating queue reconciliation', () => {
  const routeSource = fs.readFileSync(path.join(__dirname, '../routes/extraction.js'), 'utf8');
  assert.match(routeSource, /const reconcileAfterSyncExtraction = async/);
  assert.match(routeSource, /if \(req\.internalQueueWorker\) return/);
  assert.match(routeSource, /await reconcileAfterSyncExtraction\(doc\)/);
});

function createActiveSessionTestApp(t, { fromImpl, rpcImpl }) {
  const oldFrom = database.supabase.from;
  const oldRpc = database.supabase.rpc;
  database.supabase.from = fromImpl;
  if (rpcImpl) database.supabase.rpc = rpcImpl;

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 'ca-user-1' };
    next();
  });
  app.use('/extraction', extractionRouter);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    database.supabase.from = oldFrom;
    database.supabase.rpc = oldRpc;
  });
  return server;
}

test('GET /review-sessions/active degrades gracefully when extraction_versions lookup fails', async (t) => {
  const sessionRow = {
    id: '11111111-1111-4111-8111-111111111111',
    client_id: '22222222-2222-4222-8222-222222222222',
    status: 'active',
    created_at: '2026-12-18T10:00:00Z',
    updated_at: '2026-12-18T10:00:00Z',
  };
  const itemRow = {
    id: '33333333-3333-4333-8333-333333333333',
    document_id: '44444444-4444-4444-8444-444444444444',
    queue_order: 1,
    source_kind: 'cloud',
    file_name: 'invoice.pdf',
    category: 'GST',
    assessment_year: null,
    status: 'ready_for_review',
    error_message: null,
  };
  const docRow = {
    id: '44444444-4444-4444-8444-444444444444',
    file_name: 'invoice.pdf',
    category: 'GST',
    status: 'Review',
    extracted_data: { grand_total: 1000 },
    extraction_status: 'extracted',
    current_extraction_version: 1,
  };

  const server = createActiveSessionTestApp(t, {
    fromImpl: (table) => {
      if (table === 'extraction_review_sessions') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: async () => ({ data: [sessionRow], error: null }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'extraction_review_session_items') {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({ data: [itemRow], error: null }),
            }),
          }),
        };
      }
      if (table === 'documents_metadata') {
        return {
          select: () => ({
            in: () => ({
              is: async () => ({ data: [docRow], error: null }),
            }),
          }),
        };
      }
      if (table === 'extraction_versions') {
        return {
          select: () => ({
            in: () => ({
              order: async () => ({ data: null, error: { code: 'PGRST205', message: 'missing extraction_versions' } }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  });

  await new Promise((resolve) => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/extraction/review-sessions/active`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data.id, sessionRow.id);
  assert.equal(body.data.items.length, 1);
  assert.deepEqual(body.data.items[0].document.extracted_data, { grand_total: 1000 });
  assert.equal(body.data.items[0].extractionEnvelope, null);
});

test('GET /review-sessions/active handles concurrent session completion during Verified reconciliation', async (t) => {
  const sessionRow = {
    id: '11111111-1111-4111-8111-111111111111',
    client_id: '22222222-2222-4222-8222-222222222222',
    status: 'active',
    created_at: '2026-12-18T10:00:00Z',
    updated_at: '2026-12-18T10:00:00Z',
  };
  let sessionLookups = 0;

  const server = createActiveSessionTestApp(t, {
    fromImpl: (table) => {
      if (table === 'extraction_review_sessions') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: async () => {
                    sessionLookups += 1;
                    return { data: sessionLookups === 1 ? [sessionRow] : [], error: null };
                  },
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'extraction_review_session_items') {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({
                data: [{
                  id: '33333333-3333-4333-8333-333333333333',
                  document_id: '44444444-4444-4444-8444-444444444444',
                  queue_order: 1,
                  source_kind: 'cloud',
                  file_name: 'invoice.pdf',
                  category: 'GST',
                  assessment_year: null,
                  status: 'ready_for_review',
                  error_message: null,
                }],
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'documents_metadata') {
        return {
          select: () => ({
            in: () => ({
              is: async () => ({
                data: [{
                  id: '44444444-4444-4444-8444-444444444444',
                  file_name: 'invoice.pdf',
                  category: 'GST',
                  status: 'Verified',
                  extracted_data: { grand_total: 1000 },
                  extraction_status: 'approved',
                  current_extraction_version: 1,
                }],
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'extraction_versions') {
        return {
          select: () => ({
            in: () => ({
              order: async () => ({ data: [], error: null }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
    rpcImpl: async () => ({ data: null, error: { code: 'P0002', message: 'Active review session not found.' } }),
  });

  await new Promise((resolve) => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/extraction/review-sessions/active`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data, null);
});

test('GET /review-sessions/active classifies missing schema vs transient DB errors', async (t) => {
  let mode = 'schema';
  const server = createActiveSessionTestApp(t, {
    fromImpl: (table) => {
      if (table === 'extraction_review_sessions') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: async () => ({
                    data: null,
                    error: mode === 'schema'
                      ? { code: 'PGRST205', message: "Could not find the table 'public.extraction_review_sessions' in the schema cache" }
                      : { code: '57P01', message: 'terminating connection due to administrator command' },
                  }),
                }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  });

  await new Promise((resolve) => server.once('listening', resolve));

  const schemaRes = await fetch(`http://127.0.0.1:${server.address().port}/extraction/review-sessions/active`);
  assert.equal(schemaRes.status, 503);
  const schemaBody = await schemaRes.json();
  assert.equal(schemaBody.success, false);
  assert.equal(schemaBody.code, 'REVIEW_SESSION_SCHEMA_UNAVAILABLE');
  assert.equal(schemaBody.retryable, false);

  mode = 'transient';
  const tempRes = await fetch(`http://127.0.0.1:${server.address().port}/extraction/review-sessions/active`);
  assert.equal(tempRes.status, 503);
  const tempBody = await tempRes.json();
  assert.equal(tempBody.success, false);
  assert.equal(tempBody.code, 'REVIEW_SESSION_TEMP_UNAVAILABLE');
  assert.equal(tempBody.retryable, true);
  assert.match(tempBody.message, /Your cloud documents remain unchanged/);
});
