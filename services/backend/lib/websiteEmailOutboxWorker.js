const { supabase, isConnected } = require('../db/supabase');
const { isRetryableWorkerError, withWorkerClaimSlot } = require('./workerLoadControl');
const {
  escapeHtml,
  getResendConfigurationIssue,
  isResendConfigured,
  sendEmail
} = require('./resend');
const { decryptVerificationUrl } = require('./websiteEmailVerification');

const CLAIM_LIMIT = 10;
let polling = false;
let lastPollFailed = false;
let lastPollRetryable = true;
let cleanupFailed = false;
let cleanupRetryable = true;

async function cleanupExpiredWebsiteVerifications(database = supabase) {
  cleanupFailed = false;
  cleanupRetryable = true;
  if (!database) return 0;
  try {
    const { data, error } = await withWorkerClaimSlot(
      () => database.rpc('cleanup_expired_website_email_verifications'),
      'cleanup_expired_website_email_verifications'
    );
    if (error) throw error;
    return Number(data) || 0;
  } catch (error) {
    cleanupFailed = true;
    cleanupRetryable = isRetryableWorkerError(error);
    console.error('[Website Email] Could not clean up expired verifications:', error.message);
    return 0;
  }
}

function renderEmailTemplate(template, variables = {}, html = false) {
  if (typeof template !== 'string') throw new Error('Email template content is missing.');

  for (const placeholder of template.match(/\{\{[^{}]*\}\}/g) || []) {
    if (!/^\{\{[A-Za-z0-9_]+\}\}$/.test(placeholder)) {
      throw new Error('Email template contains an unsupported placeholder.');
    }
  }

  const rendered = template.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_placeholder, key) => {
    if (!Object.prototype.hasOwnProperty.call(variables, key)) {
      throw new Error(`Email template variable "${key}" is missing.`);
    }
    const value = String(variables[key] ?? '').replace(/[\x00-\x1f\x7f]/g, ' ');
    return html ? escapeHtml(value) : value.replace(/[\r\n\x00-\x1f\x7f]/g, ' ');
  });

  return rendered;
}

async function processWebsiteEmailJob(database, job, emailSender) {
  try {
    const recipient = String(job.recipient_email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
      throw new Error('The email outbox record has an invalid recipient address.');
    }

    const { data: template, error: templateError } = await database.from('website_email_templates')
      .select('subject, html_template, text_template, is_active')
      .eq('template_key', job.template_key)
      .maybeSingle();
    if (templateError) throw templateError;
    if (!template || !template.is_active) throw new Error(`Email template "${job.template_key}" is unavailable.`);

    const variables = { ...(job.template_variables || {}) };
    if (job.template_key === 'email_verification') {
      variables.verification_url = decryptVerificationUrl(variables.verification_url_ciphertext);
      delete variables.verification_url_ciphertext;
    }
    const result = await emailSender({
      to: recipient,
      subject: renderEmailTemplate(template.subject, variables),
      html: renderEmailTemplate(template.html_template, variables, true),
      text: renderEmailTemplate(template.text_template, variables),
      idempotencyKey: `website-email/${job.id}`
    });

    if (!result?.success || result.source !== 'resend') {
      throw new Error(result?.error || 'Resend did not confirm delivery.');
    }

    const { data: completed, error: completeError } = await database.rpc('complete_website_email_outbox', {
      p_outbox_id: job.id,
      p_resend_message_id: result.id || null
    });
    if (completeError) throw completeError;
    if (completed !== true) throw new Error('The email outbox record could not be marked as sent.');
    console.info(`[Website Email] Delivered outbox job ${job.id}.`);
    return true;
  } catch (error) {
    console.error(`[Website Email] Outbox job ${job.id} failed:`, error.message);
    try {
      const { error: failError } = await database.rpc('fail_website_email_outbox', {
        p_outbox_id: job.id,
        p_error: error.message
      });
      if (failError) {
        console.error(`[Website Email] Could not record failure for job ${job.id}:`, failError.message);
      }
    } catch (failError) {
      console.error(`[Website Email] Could not record failure for job ${job.id}:`, failError.message);
    }
    return false;
  }
}

async function processWebsiteEmailOutboxBatch({
  database = supabase,
  emailSender = sendEmail,
  resendConfigured = isResendConfigured,
  senderConfigurationIssue = getResendConfigurationIssue
} = {}) {
  if (!database) return { processed: 0, skipped: 'database_unavailable' };
  if (!resendConfigured()) return { processed: 0, skipped: 'resend_not_configured' };

  const senderIssue = senderConfigurationIssue();
  if (senderIssue) {
    console.error(`[Website Email] ${senderIssue}`);
    return { processed: 0, skipped: 'sender_not_configured' };
  }

  const { data: jobs, error } = await withWorkerClaimSlot(() => database.rpc('claim_website_email_outbox', {
    p_limit: CLAIM_LIMIT
  }), 'claim_website_email_outbox');
  if (error) throw new Error(`Could not claim website email outbox jobs: ${error.message}`);

  let processed = 0;
  for (const job of jobs || []) {
    await processWebsiteEmailJob(database, job, emailSender);
    processed += 1;
  }
  return { processed };
}

async function pollWebsiteEmailOutbox() {
  if (!isConnected || !supabase || polling) return 0;
  polling = true;
  lastPollFailed = false;
  lastPollRetryable = true;
  try {
    const result = await processWebsiteEmailOutboxBatch();
    return result?.processed || 0;
  } catch (error) {
    lastPollFailed = true;
    lastPollRetryable = isRetryableWorkerError(error);
    console.error('[Website Email] Could not process outbox jobs:', error.message);
    return 0;
  } finally {
    polling = false;
  }
}

module.exports = {
  pollWebsiteEmailOutbox,
  cleanupExpiredWebsiteVerifications,
  didCleanupFail: () => cleanupFailed,
  canRetryCleanup: () => cleanupRetryable,
  didLastPollFail: () => lastPollFailed,
  canRetryLastPoll: () => lastPollRetryable,
  processWebsiteEmailJob,
  processWebsiteEmailOutboxBatch,
  renderEmailTemplate,
};
