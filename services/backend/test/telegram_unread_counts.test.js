const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('unread RPC aggregates counts per owned client and is service-role-only', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'telegram_unread_counts.sql'), 'utf8');
  assert.match(sql, /RETURNS TABLE \(client_id UUID, unread_count BIGINT\)/i);
  assert.match(sql, /INNER JOIN public\.clients[\s\S]*client\.user_id = p_user_id/i);
  assert.match(sql, /message\.direction = 'inbound'[\s\S]*message\.is_read = false/i);
  assert.match(sql, /GROUP BY message\.client_id/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.get_telegram_unread_counts\(UUID\) FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.get_telegram_unread_counts\(UUID\) TO service_role/i);
});

test('unread endpoint consumes aggregate counts without downloading individual message rows', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'routes', 'telegram.js'), 'utf8');
  const route = source.match(/router\.get\('\/unread',[\s\S]*?\n\}\);/);
  assert.ok(route, 'unread route should exist');
  assert.match(route[0], /rpc\('get_telegram_unread_counts'/);
  assert.match(route[0], /Number\(row\.unread_count\)/);
  assert.match(route[0], /TELEGRAM_UNREAD_CACHE_TTL_MS/);
  assert.match(route[0], /TELEGRAM_UNREAD_STALE_TTL_MS/);
  assert.match(route[0], /available: false, degraded: true/);
  assert.match(route[0], /runWithSupabaseSource\('route:telegram-unread'/);
  assert.doesNotMatch(route[0], /\.from\('telegram_messages'\)/);
});
