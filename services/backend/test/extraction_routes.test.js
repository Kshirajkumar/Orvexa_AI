const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const extractionRouter = require('../routes/extraction');

test('client-generated extraction results are rejected by the retired save endpoint', async (t) => {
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

  assert.equal(response.status, 410);
  assert.deepEqual(await response.json(), {
    success: false,
    code: 'SERVER_PIPELINE_REQUIRED',
    message: 'Client-generated extraction results are no longer accepted. Use the standard extraction pipeline.',
  });
});
