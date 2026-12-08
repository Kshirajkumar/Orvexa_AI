const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { captureWhatsAppWebhookBody, verifyWhatsAppWebhookSignature } = require('../lib/whatsappWebhookSecurity');
const { validateTaskPatch } = require('../lib/deadlinePatch');
const { normalizeWhatsAppDigits, findUniquePhoneMatch } = require('../lib/whatsappMatching');
const { getLinkedPortalClientId } = require('../lib/portalAccountLink');

test('WhatsApp signature verification covers raw body and rejects malformed signatures', () => {
  const body = Buffer.from('{"entry":[]}', 'utf8');
  const secret = 'test-secret';
  const digest = crypto.createHmac('sha256', secret).update(body).digest('hex');

  assert.equal(verifyWhatsAppWebhookSignature(body, `sha256=${digest}`, secret), true);
  assert.equal(verifyWhatsAppWebhookSignature(Buffer.from('{"entry":[1]}'), `sha256=${digest}`, secret), false);
  assert.equal(verifyWhatsAppWebhookSignature(body, digest, secret), false);
  assert.equal(verifyWhatsAppWebhookSignature(body, `sha256=${digest}`, ''), false);
});

test('WhatsApp raw body is captured only for the webhook route', () => {
  const webhookRequest = { originalUrl: '/api/v1/whatsapp/webhook?source=test' };
  const otherRequest = { originalUrl: '/api/v1/clients' };
  const body = Buffer.from('payload');

  captureWhatsAppWebhookBody(webhookRequest, {}, body);
  captureWhatsAppWebhookBody(otherRequest, {}, body);

  assert.deepEqual(webhookRequest.rawBody, body);
  assert.equal(Object.hasOwn(otherRequest, 'rawBody'), false);
});

test('WhatsApp phone matching requires a single exact normalized match', () => {
  assert.equal(normalizeWhatsAppDigits('+91 (98200) 11223'), '9820011223');
  assert.equal(normalizeWhatsAppDigits('9820011223'), '9820011223');

  const clients = [
    { id: 'client-1', name: 'Exact', phone: '+91 98200 11223' },
    { id: 'client-2', name: 'Substring', phone: '+91 98200112230' },
  ];
  assert.deepEqual(findUniquePhoneMatch(clients, '+919820011223'), {
    id: 'client-1',
    name: 'Exact',
  });
  assert.equal(findUniquePhoneMatch([
    { id: 'client-1', name: 'One', phone: '+91 98200 11223' },
    { id: 'client-2', name: 'Two', phone: '9820011223' },
  ], '+919820011223'), null);
  assert.equal(findUniquePhoneMatch(clients, '+9198200112230'), null);
});

test('portal enrollment refuses to reuse an Auth identity already linked to a client', async () => {
  const supabase = {
    from(table) {
      assert.equal(table, 'client_portal_access');
      return {
        select() {
          return this;
        },
        eq(field, value) {
          assert.equal(field, 'user_id');
          assert.equal(value, 'linked-auth-user');
          return this;
        },
        maybeSingle: async () => ({
          data: { client_id: 'client-a' },
          error: null,
        }),
      };
    },
  };

  assert.equal(await getLinkedPortalClientId(supabase, 'linked-auth-user'), 'client-a');
});

test('deadline patch accepts allowed values and rejects ownership or invalid fields', () => {
  assert.deepEqual(validateTaskPatch({
    status: 'In Progress',
    progress: 50,
    due_date: '2026-10-31',
    notes: 'Waiting for documents'
  }), {
    status: 'In Progress',
    progress: 50,
    due_date: '2026-10-31',
    notes: 'Waiting for documents'
  });

  for (const patch of [
    { client_id: 'another-client' },
    { status: 'Unknown' },
    { progress: 101 },
    { due_date: '2026-02-30' },
    { unexpected: 'value' },
    {}
  ]) {
    assert.throws(() => validateTaskPatch(patch));
  }
});

test('backend defaults deny oversized bodies and expose only a public health summary', () => {
  const indexPath = path.join(__dirname, '..', 'index.js');
  const indexSource = fs.readFileSync(indexPath, 'utf8');

  assert.match(indexSource, /DEFAULT_BODY_LIMIT = '1mb'/);
  assert.doesNotMatch(indexSource, /limit: '100mb'/);
  assert.match(indexSource, /app\.get\('\/api\/v1\/health', \(_req, res\)/);
  assert.match(indexSource, /app\.get\('\/api\/v1\/health\/ready', async \(_req, res\)/);
  assert.match(indexSource, /app\.get\('\/api\/v1\/health\/detailed', requireOpsToken/);
  assert.doesNotMatch(indexSource, /origin: '\*'/);
  assert.doesNotMatch(indexSource, /message: 'Internal server error',[\s\S]*err\.message/);
});

test('invoice export SQL keeps source invoices GST and export documents Extracted', () => {
  const sqlPath = path.join(__dirname, '..', 'db', 'invoice_review_workflow.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  const reviewStart = sql.indexOf('CREATE OR REPLACE FUNCTION public.begin_invoice_review(');
  const exportStart = sql.indexOf('CREATE OR REPLACE FUNCTION public.register_invoice_export_version(');
  const exportBodyStart = sql.indexOf('AS $$', exportStart);
  const exportEnd = sql.indexOf('$$;', exportBodyStart);

  assert.notEqual(reviewStart, -1);
  assert.notEqual(exportStart, -1);
  assert.match(sql.slice(reviewStart, exportStart), /AND d\.category = 'GST'/);
  assert.match(sql.slice(exportStart, exportEnd), /AND d\.category = 'Extracted'/);
  assert.doesNotMatch(sql.slice(exportStart, exportEnd), /AND d\.category = 'GST'/);
});
