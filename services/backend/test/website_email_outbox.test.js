const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
process.env.SUPABASE_SECRET_KEY = 'sb_secret_website_outbox_test_key';
const resend = require('../lib/resend');
const { encryptVerificationUrl } = require('../lib/websiteEmailVerification');
const {
  processWebsiteEmailOutboxBatch,
  cleanupExpiredWebsiteVerifications,
  renderEmailTemplate
} = require('../lib/websiteEmailOutboxWorker');

test('verification cleanup runs independently from outbox claims', async () => {
  const calls = [];
  const database = { rpc: async (name) => { calls.push(name); return { data: 3, error: null }; } };
  assert.equal(await cleanupExpiredWebsiteVerifications(database), 3);
  assert.deepEqual(calls, ['cleanup_expired_website_email_verifications']);
});

test('email templates escape HTML variables and reject missing placeholders', () => {
  assert.equal(renderEmailTemplate('<p>Hello {{name}}</p>', { name: '<Taylor & Co>' }, true), '<p>Hello &lt;Taylor &amp; Co&gt;</p>');
  assert.equal(renderEmailTemplate('Hello {{name}}', { name: 'Taylor\nJones' }), 'Hello Taylor Jones');
  assert.equal(renderEmailTemplate('{{name}}', { name: '{{not_a_template_token}}' }, true), '{{not_a_template_token}}');
  assert.throws(() => renderEmailTemplate('Hello {{name}}', {}), /variable "name" is missing/);
});

test('verification URLs are encrypted and authenticated before they enter the outbox', async () => {
  const { decryptVerificationUrl } = require('../lib/websiteEmailVerification');
  const url = 'https://example.test/verify-email#token=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const encrypted = encryptVerificationUrl(url);
  assert.notEqual(encrypted, url);
  assert.equal(decryptVerificationUrl(encrypted), url);
  const [version, iv, authTag, encodedCiphertext] = encrypted.split('.');
  const tamperedCiphertext = Buffer.from(encodedCiphertext, 'base64url');
  tamperedCiphertext[0] ^= 1;
  assert.throws(() => decryptVerificationUrl(`${version}.${iv}.${authTag}.${tamperedCiphertext.toString('base64url')}`));
});

test('sendEmail forwards outbox idempotency keys to the Resend SDK', async () => {
  const previousKey = process.env.RESEND_API_KEY;
  const previousFrom = process.env.RESEND_FROM_EMAIL;
  process.env.RESEND_API_KEY = 're_test_idempotency';
  process.env.RESEND_FROM_EMAIL = 'Orvexa <onboarding@resend.dev>';
  const client = resend.getResendClient();
  const originalSend = client.emails.send;
  let receivedOptions;
  client.emails.send = async (_payload, options) => {
    receivedOptions = options;
    return { data: { id: 'resend-idempotent' }, error: null };
  };

  try {
    const result = await resend.sendEmail({
      to: 'taylor@example.com',
      subject: 'Test',
      html: '<p>Test</p>',
      idempotencyKey: 'website-email/outbox-test'
    });
    assert.equal(result.success, true);
    assert.deepEqual(receivedOptions, { idempotencyKey: 'website-email/outbox-test' });
  } finally {
    client.emails.send = originalSend;
    if (previousKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousKey;
    if (previousFrom === undefined) delete process.env.RESEND_FROM_EMAIL;
    else process.env.RESEND_FROM_EMAIL = previousFrom;
  }
});

test('website email outbox delivers a rendered message idempotently and marks it sent', async () => {
  const calls = [];
  const job = {
    id: 'outbox-1',
    template_key: 'waitlist_confirmation',
    recipient_email: 'taylor@example.com',
    template_variables: { name: '<Taylor>' }
  };
  const template = {
    subject: 'Welcome {{name}}',
    html_template: '<p>Hello {{name}}</p>',
    text_template: 'Hello {{name}}',
    is_active: true
  };
  const database = {
    rpc: async (name, args) => {
      calls.push({ type: 'rpc', name, args });
      if (name === 'claim_website_email_outbox') return { data: [job], error: null };
      if (name === 'cleanup_expired_website_email_verifications') return { data: 0, error: null };
      return { data: true, error: null };
    },
    from: (table) => ({
      select: () => ({
        eq: (_column, templateKey) => ({
          maybeSingle: async () => {
            calls.push({ type: 'select', table, templateKey });
            return { data: template, error: null };
          }
        })
      })
    })
  };
  const result = await processWebsiteEmailOutboxBatch({
    database,
    resendConfigured: () => true,
    senderConfigurationIssue: () => null,
    emailSender: async (message) => {
      calls.push({ type: 'send', message });
      return { success: true, source: 'resend', id: 'resend-1' };
    }
  });

  assert.deepEqual(result, { processed: 1 });
  const send = calls.find((call) => call.type === 'send').message;
  assert.equal(send.to, 'taylor@example.com');
  assert.equal(send.subject, 'Welcome <Taylor>');
  assert.equal(send.html, '<p>Hello &lt;Taylor&gt;</p>');
  assert.equal(send.text, 'Hello <Taylor>');
  assert.equal(send.idempotencyKey, 'website-email/outbox-1');
  assert.ok(calls.some((call) => call.name === 'complete_website_email_outbox' && call.args.p_resend_message_id === 'resend-1'));
});

test('verification email links are decrypted only inside the sender worker', async () => {
  const url = 'https://example.test/verify-email#token=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const job = {
    id: 'verify-job',
    event_key: 'verification:waitlist:token-hash',
    template_key: 'email_verification',
    recipient_email: 'taylor@example.com',
    template_variables: { verification_url_ciphertext: encryptVerificationUrl(url) }
  };
  let sentMessage;
  const database = {
    rpc: async (name) => {
      if (name === 'cleanup_expired_website_email_verifications') return { data: 0, error: null };
      if (name === 'claim_website_email_outbox') return { data: [job], error: null };
      return { data: true, error: null };
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: {
              subject: 'Confirm your email',
              html_template: '<a href="{{verification_url}}">Confirm</a>',
              text_template: '{{verification_url}}',
              is_active: true
            },
            error: null
          })
        })
      })
    })
  };

  await processWebsiteEmailOutboxBatch({
    database,
    resendConfigured: () => true,
    senderConfigurationIssue: () => null,
    emailSender: async (message) => {
      sentMessage = message;
      return { success: true, source: 'resend', id: 'resend-verify' };
    }
  });

  assert.equal(sentMessage.html, `<a href="${url}">Confirm</a>`);
  assert.equal(sentMessage.text, url);
  assert.equal(sentMessage.html.includes('verification_url_ciphertext'), false);
});

test('website email outbox records delivery failures for retry', async () => {
  const calls = [];
  const database = {
    rpc: async (name, args) => {
      calls.push({ name, args });
      if (name === 'claim_website_email_outbox') {
        return {
          data: [{
            id: 'outbox-2',
            template_key: 'survey_thank_you',
            recipient_email: 'taylor@example.com',
            template_variables: {}
          }],
          error: null
        };
      }
      if (name === 'cleanup_expired_website_email_verifications') return { data: 0, error: null };
      return { data: 'pending', error: null };
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: {
              subject: 'Thank you',
              html_template: '<p>Thank you</p>',
              text_template: 'Thank you',
              is_active: true
            },
            error: null
          })
        })
      })
    })
  };

  await processWebsiteEmailOutboxBatch({
    database,
    resendConfigured: () => true,
    senderConfigurationIssue: () => null,
    emailSender: async () => ({ success: false, source: 'resend', error: 'provider unavailable' })
  });

  assert.ok(calls.some((call) => call.name === 'fail_website_email_outbox' && call.args.p_outbox_id === 'outbox-2'));
  assert.ok(!calls.some((call) => call.name === 'complete_website_email_outbox'));
});

test('a failure to record one delivery error does not stop the remaining batch', async () => {
  const calls = [];
  const jobs = ['first', 'second'].map((id) => ({
    id,
    template_key: 'survey_thank_you',
    recipient_email: `${id}@example.com`,
    template_variables: {}
  }));
  const database = {
    rpc: async (name, args) => {
      calls.push({ name, args });
      if (name === 'claim_website_email_outbox') return { data: jobs, error: null };
      if (name === 'cleanup_expired_website_email_verifications') return { data: 0, error: null };
      if (name === 'fail_website_email_outbox') throw new Error('database unavailable');
      return { data: true, error: null };
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: {
              subject: 'Thank you',
              html_template: '<p>Thank you</p>',
              text_template: 'Thank you',
              is_active: true
            },
            error: null
          })
        })
      })
    })
  };
  let sendCount = 0;

  await processWebsiteEmailOutboxBatch({
    database,
    resendConfigured: () => true,
    senderConfigurationIssue: () => null,
    emailSender: async () => {
      sendCount += 1;
      return sendCount === 1
        ? { success: false, source: 'resend', error: 'provider unavailable' }
        : { success: true, source: 'resend', id: 'resend-2' };
    }
  });

  assert.equal(sendCount, 2);
  assert.ok(calls.some((call) => call.name === 'complete_website_email_outbox' && call.args.p_outbox_id === 'second'));
});

test('website email outbox does not claim jobs until Resend is configured', async () => {
  let claimCount = 0;
  let cleanupCount = 0;
  const database = {
    rpc: async (name) => {
      if (name === 'claim_website_email_outbox') claimCount += 1;
      if (name === 'cleanup_expired_website_email_verifications') cleanupCount += 1;
      return { data: [], error: null };
    }
  };

  const result = await processWebsiteEmailOutboxBatch({
    database,
    resendConfigured: () => false,
    senderConfigurationIssue: () => null
  });

  assert.deepEqual(result, { processed: 0, skipped: 'resend_not_configured' });
  assert.equal(cleanupCount, 0);
  assert.equal(claimCount, 0);
});

test('database-seeded templates match the reviewed email template files', () => {
  const migration = fs.readFileSync(path.join(__dirname, '..', 'db', 'website_email_outbox.sql'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.join_website_waitlist\(text, boolean, text, text\)\s+FROM PUBLIC, anon, authenticated/i);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.join_website_waitlist\(text, boolean, text, text\)\s+TO service_role/i);
  assert.match(migration, /REVOKE INSERT ON TABLE public\.validation_survey FROM PUBLIC, anon, authenticated/i);
  assert.match(migration, /GRANT INSERT ON TABLE public\.validation_survey TO service_role/i);
  assert.match(migration, /NEW\.email_verified_at IS NOT NULL/i);
  assert.match(migration, /template_variables = '\{\}'::jsonb/i);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.confirm_website_email\(text\) FROM PUBLIC, anon, authenticated/i);
  assert.match(migration, /verification_url_ciphertext/);
  assert.doesNotMatch(migration, /jsonb_build_object\('verification_url', p_verification_url\)/);
  for (const [key, htmlMarker, textMarker, htmlFile, textFile] of [
    ['waitlist_confirmation', '$waitlist_html$', '$waitlist_text$', 'waitlist-confirmation.html', 'waitlist-confirmation.txt'],
    ['survey_thank_you', '$survey_html$', '$survey_text$', 'survey-thank-you.html', 'survey-thank-you.txt'],
    ['email_verification', '$verification_html$', '$verification_text$', 'email-verification.html', 'email-verification.txt']
  ]) {
    const start = migration.indexOf(`'${key}'`);
    assert.notEqual(start, -1, `Missing database seed for ${key}`);
    const section = migration.slice(start);
    const htmlStart = section.indexOf(`${htmlMarker}\n`) + htmlMarker.length + 1;
    const htmlEnd = section.indexOf(`\n${htmlMarker}`, htmlStart);
    const textStart = section.indexOf(`${textMarker}\n`, htmlEnd) + textMarker.length + 1;
    const textEnd = section.indexOf(`\n${textMarker}`, textStart);
    const seededHtml = section.slice(htmlStart, htmlEnd);
    const seededText = section.slice(textStart, textEnd);
    const fileHtml = fs.readFileSync(path.join(__dirname, '..', 'email-templates', htmlFile), 'utf8').replace(/\r\n/g, '\n').trimEnd();
    const fileText = fs.readFileSync(path.join(__dirname, '..', 'email-templates', textFile), 'utf8').replace(/\r\n/g, '\n').trimEnd();

    assert.equal(seededHtml, fileHtml, `${key} HTML seed is out of sync`);
    assert.equal(seededText, fileText, `${key} text seed is out of sync`);
  }
});
