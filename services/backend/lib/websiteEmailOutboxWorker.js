const { supabase, isConnected } = require('../db/supabase');
const { getNextWorkerPollDelay, getWorkerStartupDelay, isRetryableWorkerError, withWorkerClaimSlot } = require('./workerLoadControl');
const {
  escapeHtml,
  getResendConfigurationIssue,
  isResendConfigured,
  sendEmail
} = require('./resend');
const { decryptVerificationUrl } = require('./websiteEmailVerification');

const POLL_INTERVAL_MS = 30_000;
const MAX_IDLE_POLL_INTERVAL_MS = 120_000;
const CLAIM_LIMIT = 10;
let pollTimer = null;
let startupTimer = null;
let polling = false;
let running = false;
let currentDelayMs = POLL_INTERVAL_MS;
let lastPollFailed = false;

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
  const { error: cleanupError } = await withWorkerClaimSlot(() => database.rpc('cleanup_expired_website_email_verifications'), 'cleanup_expired_website_email_verifications');
  if (cleanupError) throw new Error(`Could not clean up expired email verifications: ${cleanupError.message}`);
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
  try {
    const result = await processWebsiteEmailOutboxBatch();
    return result?.processed || 0;
  } catch (error) {
    lastPollFailed = true;
    if (!isRetryableWorkerError(error)) running = false;
    console.error('[Website Email] Could not process outbox jobs:', error.message);
    return 0;
  } finally {
    polling = false;
  }
}

function scheduleNextOutboxPoll() {
  if (!running) return;
  pollTimer = setTimeout(async () => {
    const processed = await pollWebsiteEmailOutbox();
    currentDelayMs = getNextWorkerPollDelay({ processed, failed: lastPollFailed, currentDelayMs, baseDelayMs: POLL_INTERVAL_MS, maxDelayMs: MAX_IDLE_POLL_INTERVAL_MS });
    scheduleNextOutboxPoll();
  }, currentDelayMs);
  pollTimer.unref?.();
}

function startWebsiteEmailOutboxWorker() {
  if (running || pollTimer || !isConnected || !supabase) return;
  running = true;
  currentDelayMs = POLL_INTERVAL_MS;
  startupTimer = setTimeout(() => {
    startupTimer = null;
    if (!running) return;
    void pollWebsiteEmailOutbox().then((processed) => {
      currentDelayMs = getNextWorkerPollDelay({ processed, failed: lastPollFailed, currentDelayMs, baseDelayMs: POLL_INTERVAL_MS, maxDelayMs: MAX_IDLE_POLL_INTERVAL_MS });
      scheduleNextOutboxPoll();
    });
  }, getWorkerStartupDelay(POLL_INTERVAL_MS));
  startupTimer.unref?.();
  console.log('[Website Email] Transactional email outbox worker started (adaptive 30s-120s polling).');
}

function stopWebsiteEmailOutboxWorker() {
  running = false;
  if (startupTimer) clearTimeout(startupTimer);
  startupTimer = null;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

module.exports = {
  processWebsiteEmailJob,
  processWebsiteEmailOutboxBatch,
  renderEmailTemplate,
  startWebsiteEmailOutboxWorker,
  stopWebsiteEmailOutboxWorker
};
