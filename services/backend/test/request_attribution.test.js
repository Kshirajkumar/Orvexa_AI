const assert = require('node:assert/strict');
const test = require('node:test');
const { getRequestAttribution } = require('../lib/requestAttribution');

function request(hostname, clientApplication) {
  return {
    hostname,
    get: (name) => name === 'X-Client-Application' ? clientApplication : undefined
  };
}

test('request attribution identifies Orvexa desktop traffic on the primary API host', () => {
  assert.deepEqual(getRequestAttribution(request('api.getorvexa.in', 'orvexa-desktop')), {
    clientApplication: 'orvexa-desktop',
    apiOrigin: 'https://api.getorvexa.in'
  });
});

test('request attribution identifies Orvexa web traffic on the primary API host', () => {
  assert.deepEqual(getRequestAttribution(request('api.getorvexa.in', 'orvexa-web')), {
    clientApplication: 'orvexa-web',
    apiOrigin: 'https://api.getorvexa.in'
  });
});

test('request attribution identifies website traffic on the legacy Render host', () => {
  assert.deepEqual(getRequestAttribution(request('orvexa-ai-8vbc.onrender.com', 'orvexa-website')), {
    clientApplication: 'orvexa-website',
    apiOrigin: 'https://orvexa-ai-8vbc.onrender.com'
  });
});

test('request attribution does not log unrecognized host or client values', () => {
  assert.deepEqual(getRequestAttribution(request('attacker.example', 'user-supplied-value')), {
    clientApplication: 'unknown',
    apiOrigin: 'unknown'
  });
});
