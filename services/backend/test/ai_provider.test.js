const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const aiProviderSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'aiProvider.js'), 'utf8');
const { recordIntegrationUse } = require('../lib/aiProvider');

test('aiProvider does not call clearTimeout on undeclared timeout variable in finally block', () => {
  assert.doesNotMatch(aiProviderSource, /finally\s*\{\s*clearTimeout\(timeout\);?\s*\}/);
  assert.doesNotMatch(aiProviderSource, /clearTimeout\(timeout\)/);
});

test('generateGeminiChat has proper error handling without ReferenceError', () => {
  assert.match(aiProviderSource, /PROVIDER_TIMEOUT/);
  assert.match(aiProviderSource, /The AI provider took too long to respond/);
  assert.match(aiProviderSource, /The AI provider could not be reached/);
});

test('integration last-used metadata writes are throttled per integration', async () => {
  const integrationId = `throttle-test-${Date.now()}-${Math.random()}`;
  const writes = [];
  const database = {
    from(table) {
      assert.equal(table, 'integration_secrets');
      return {
        update(value) {
          writes.push(value);
          return {
            async eq(column, id) {
              assert.equal(column, 'id');
              assert.equal(id, integrationId);
              return { error: null };
            },
          };
        },
      };
    },
  };

  assert.equal(await recordIntegrationUse(database, integrationId, 1_000_000), true);
  assert.equal(await recordIntegrationUse(database, integrationId, 1_001_000), false);
  assert.equal(await recordIntegrationUse(database, integrationId, 1_301_000), true);
  assert.equal(writes.length, 2);
});
