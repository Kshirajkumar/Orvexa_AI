const assert = require('node:assert/strict');
const test = require('node:test');
const { matchesFileSignature } = require('../lib/fileValidation');

test('accepts a JSON object or array and rejects invalid JSON and scalar roots', () => {
  assert.equal(matchesFileSignature('JSON', Buffer.from('{"pan":"ABCDE1234F"}')), true);
  assert.equal(matchesFileSignature('JSON', Buffer.from('[{"amount":10}]')), true);
  assert.equal(matchesFileSignature('JSON', Buffer.from('not json')), false);
  assert.equal(matchesFileSignature('JSON', Buffer.from('"plain text"')), false);
});
