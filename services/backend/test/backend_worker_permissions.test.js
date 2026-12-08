const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'backend_worker_permissions.sql'), 'utf8');

test('Render worker permissions cover cleanup and Telegram schedule workers', () => {
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.claim_storage_cleanup_job\(\) TO service_role/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE\s+ON TABLE public\.storage_cleanup_jobs/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE\s+ON TABLE public\.client_portal_access/);
  assert.match(sql, /GRANT EXECUTE\s+ON FUNCTION public\.claim_due_telegram_message_schedules\(integer\)/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE\s+ON TABLE public\.telegram_message_schedules/);
});

test('worker permissions cover transactional email cleanup and delivery', () => {
  assert.match(sql, /GRANT SELECT ON TABLE public\.website_email_templates TO service_role/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.cleanup_expired_website_email_verifications\(\) TO service_role/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.claim_website_email_outbox\(integer\) TO service_role/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.complete_website_email_outbox\(uuid, text\) TO service_role/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.fail_website_email_outbox\(uuid, text\) TO service_role/);
});

test('worker permissions cover durable extraction review and timezone reads', () => {
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE\s+ON TABLE public\.extraction_review_sessions,/);
  assert.match(sql, /public\.extraction_review_session_items,/);
  assert.match(sql, /public\.extraction_versions\s+TO service_role/);
  assert.match(sql, /GRANT SELECT\s+ON TABLE public\.supported_country_timezones\s+TO service_role/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.start_extraction_review_session\(uuid, uuid\) TO service_role/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.append_extraction_review_session_items\(uuid, uuid, jsonb\) TO service_role/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.update_extraction_review_session_item\(uuid, uuid, uuid, text, uuid, text\) TO service_role/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.cancel_extraction_review_session\(uuid, uuid\) TO service_role/);
});
