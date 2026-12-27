const test = require('node:test');
const assert = require('node:assert/strict');
const { parseListPage, applyListPage, listPageInfo } = require('../lib/listPagination');

test('list pagination is opt-in and rejects invalid bounds', () => {
  assert.equal(parseListPage({}), null);
  assert.deepEqual(parseListPage({ limit: '200', offset: '400' }), { limit: 200, offset: 400 });
  for (const query of [{ limit: '0' }, { limit: '501' }, { offset: '-1' }, { limit: '1.5' }]) {
    assert.equal(parseListPage(query), false);
  }
});

test('list pages have stable ordering and terminate after the final page', () => {
  const calls = [];
  const query = {
    order(...args) { calls.push(args); return this; },
    range(...args) { calls.push(args); return this; }
  };
  const page = { limit: 2, offset: 4 };
  assert.equal(applyListPage(query, page), query);
  assert.deepEqual(calls, [['id', { ascending: true }], [4, 5]]);
  assert.deepEqual(listPageInfo(page, 2), { nextOffset: 6 });
  assert.deepEqual(listPageInfo(page, 1), { nextOffset: null });
});
