const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://deadlines-summary-tests.supabase.co';
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || 'sb_secret_deadlines_summary_test_key';

const database = require('../db/supabase');
const deadlinesRouter = require('../routes/deadlines');

test('deadline summary uses one owner-scoped database aggregate RPC', async (t) => {
  const oldRpc = database.supabase.rpc;
  const oldFrom = database.supabase.from;
  const calls = [];
  database.supabase.rpc = async (name, args) => {
    calls.push({ name, args });
    return {
      data: [{ total: '7', pending: '2', in_progress: '1', docs_received: '3', filed: '1' }],
      error: null,
    };
  };
  database.supabase.from = () => assert.fail('Summary must not load every task row.');

  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: '11111111-1111-4111-8111-111111111111' };
    next();
  });
  app.use('/deadlines', deadlinesRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    database.supabase.rpc = oldRpc;
    database.supabase.from = oldFrom;
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/deadlines/summary`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body.data, { total: 7, pending: 2, inProgress: 1, docsReceived: 3, filed: 1 });
  assert.deepEqual(calls, [{
    name: 'get_deadlines_summary',
    args: { p_user_id: '11111111-1111-4111-8111-111111111111' },
  }]);
});
