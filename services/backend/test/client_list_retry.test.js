const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

test('client list stops rereading after repeated cache invalidations', async () => {
  const dbPath = require.resolve('../db/supabase');
  const original = require.cache[dbPath];
  let reads = 0;
  let server;
  const database = {
    from() {
      return {
        select() { return this; },
        eq() { return this; },
        is() { return this; },
        async order() {
          reads += 1;
          const response = await fetch(server.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'Example', entity_type: 'Individual', country_id: 'IN' }),
          });
          assert.equal(response.status, 201);
          return { data: [], error: null };
        },
        insert() { return this; },
        single() { return Promise.resolve({ data: { id: 'example' }, error: null }); },
      };
    },
  };
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { supabase: database, isConnected: true } };
  const routerPath = require.resolve('../routes/clients');
  try {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 'test-user' }; next(); });
    app.use(require(routerPath));
    server = await new Promise(resolve => {
      const instance = app.listen(0, '127.0.0.1', () => {
        instance.url = `http://127.0.0.1:${instance.address().port}/`;
        resolve(instance);
      });
    });
    const response = await fetch(server.url);
    assert.equal(response.status, 503);
    assert.equal(reads, 3);
    assert.equal((await response.json()).success, false);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    delete require.cache[routerPath];
    if (original) require.cache[dbPath] = original;
    else delete require.cache[dbPath];
  }
});
