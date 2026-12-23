// Pagination is opt-in so older desktop versions retain their existing response.
function parseListPage(query) {
  if (query.limit === undefined && query.offset === undefined) return null;
  const limit = Number(query.limit ?? 200);
  const offset = Number(query.offset ?? 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 || !Number.isSafeInteger(offset) || offset < 0) {
    return false;
  }
  return { limit, offset };
}

function applyListPage(query, page) {
  return page ? query.order('id', { ascending: true }).range(page.offset, page.offset + page.limit - 1) : query;
}

function listPageInfo(page, count) {
  return page ? { nextOffset: count === page.limit ? page.offset + count : null } : undefined;
}

module.exports = { parseListPage, applyListPage, listPageInfo };
