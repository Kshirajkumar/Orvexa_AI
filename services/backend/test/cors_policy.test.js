const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const cors = require('cors');
const { corsOptions, isAllowedCorsOrigin } = require('../lib/corsPolicy');

test('production CORS allows the product web app and desktop Vite origins, and rejects unrelated origins', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.equal(isAllowedCorsOrigin('http://localhost:5173'), true);
    assert.equal(isAllowedCorsOrigin('http://127.0.0.1:5173'), true);
    assert.equal(isAllowedCorsOrigin('https://app.getorvexa.in'), true);
    assert.equal(isAllowedCorsOrigin('http://localhost:5174'), false);
    assert.equal(isAllowedCorsOrigin('https://untrusted.example'), false);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test('desktop dev preflight is answered before protected API authentication', async (t) => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';

  const app = express();
  app.use(cors(corsOptions));
  app.use('/api/v1/extraction', (_req, res) => {
    res.status(401).json({ success: false });
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/extraction/pending`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://localhost:5173',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization,x-client-application'
    }
  });

  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5173');
});
