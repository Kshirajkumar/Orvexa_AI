const express = require('express');
const crypto = require('node:crypto');
const router = express.Router();
const { supabase, isConnected } = require('../db/supabase');
const {
  createClientPortalInvite,
  decryptPortalInviteToken,
  deriveTelegramPortalInviteToken,
  encryptPortalInviteToken,
  getClientPortalInvitationLink,
  hashInviteToken,
} = require('../lib/clientPortalInvites');
const { requireAuth } = require('../middleware/requireAuth');
const { assertOwnedClient } = require('../lib/ownership');
const { invalidateClientPortalAccessCache } = require('../lib/clientPortalAccessCache');
const { isClientAccount } = require('../lib/accountRoles');
const { runWithSupabaseSource } = require('../lib/supabaseSourceAttribution');

const TELEGRAM_UNREAD_CACHE_TTL_MS = 10_000;
const TELEGRAM_UNREAD_STALE_TTL_MS = 5 * 60_000;
const TELEGRAM_CACHE_MAX_ENTRIES = 2_000;
const TELEGRAM_PREVIEWS_CACHE_TTL_MS = 10_000;
const telegramUnreadCache = new Map();
const telegramPreviewsCache = new Map();

const botToken = () => process.env.TELEGRAM_BOT_TOKEN || '';
const webhookSecret = () => process.env.TELEGRAM_WEBHOOK_SECRET || '';
const botUsername = () => String(process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');
const webhookAutoConfigureEnabled = () => String(process.env.TELEGRAM_WEBHOOK_AUTO_CONFIGURE || '').toLowerCase() === 'true';
const PORTAL_INVITE_LINK_PATTERN = /https?:\/\/[^\s<>"']+\/portal#invite=[A-Za-z0-9_-]{40,64}/gi;

function redactPortalInviteLinks(message) {
  return message.replace(PORTAL_INVITE_LINK_PATTERN, '[private client portal invitation link]');
}

function presentTelegramBody(message) {
  return redactPortalInviteLinks(String(message || '')).replace(
    /\[private client portal invitation link\]/g,
    'Secure portal invitation link redacted from message history.'
  );
}
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
function portalInvitationMessageId(clientId, chatId, token) {
  return `taxflow:portal-invite:${clientId}:${chatId}:${hash(token).slice(0, 16)}`;
}
function secretMatches(value, expected) { const left = Buffer.from(String(value || '')); const right = Buffer.from(String(expected || '')); return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right); }

function isMissingDatabaseSchema(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  return ['42P01', '42703', 'PGRST202', 'PGRST204', 'PGRST205'].includes(code)
    || /relation .* does not exist|could not find .* in the schema cache/i.test(message);
}

function databaseSetupWarning(table, error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  if (['42703', 'PGRST204'].includes(code) || /column .* does not exist|could not find .* column/i.test(message)) {
    return `The schema for public.${table} is out of date. Run the Telegram setup migrations on the Supabase project used by this backend.`;
  }
  if (isMissingDatabaseSchema(error)) {
    return `Required database table public.${table} is missing. Apply the Telegram setup migrations to the Supabase project used by this backend.`;
  }
  if (String(error?.code || '') === '42501') {
    return `The backend database role cannot access public.${table}. Verify SUPABASE_SECRET_KEY belongs to the configured Supabase project.`;
  }
  return `The backend could not verify public.${table}. Check the Supabase connection and service-role credentials.`;
}

function getMissingDatabaseTable(error) {
  const message = String(error?.message || '');
  const relationMatch = message.match(/relation\s+["']?(?:public\.)?([a-z_][a-z0-9_]*)["']?\s+does not exist/i);
  const restMatch = message.match(/could not find the table ['"]public\.([a-z_][a-z0-9_]*)['"]/i);
  return relationMatch?.[1] || restMatch?.[1] || null;
}

function getMissingDatabaseColumn(error) {
  const message = String(error?.message || '');
  const postgrestMatch = message.match(/could not find the ['"]([a-z_][a-z0-9_]*)['"] column of ['"](?:public\.)?([a-z_][a-z0-9_]*)['"]/i);
  if (postgrestMatch) return { column: postgrestMatch[1], table: postgrestMatch[2] };
  const postgresMatch = message.match(/column\s+["']?(?:public\.)?([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)["']?\s+does not exist/i);
  return postgresMatch ? { table: postgresMatch[1], column: postgresMatch[2] } : null;
}

const ACTIVE_WEBHOOK_ERROR_WINDOW_MS = 15 * 60 * 1000;

function getRecentWebhookError(webhookInfo, now = Date.now()) {
  const message = String(webhookInfo?.last_error_message || '').trim();
  if (!message) return null;
  const errorDate = Number(webhookInfo.last_error_date);
  if (!Number.isFinite(errorDate) || errorDate <= 0) {
    return { message, occurredAt: null };
  }
  const occurredAtMs = errorDate * 1000;
  // Telegram keeps the last failed delivery in getWebhookInfo even after the
  // service recovers. Only treat a failure from the last 15 minutes as active.
  if (now - occurredAtMs > ACTIVE_WEBHOOK_ERROR_WINDOW_MS) return null;
  return { message, occurredAt: new Date(occurredAtMs).toISOString() };
}

function getTelegramMediaMessageType(message) {
  const mediaTypes = [
    ['photo', message.photo],
    ['document', message.document],
    ['video', message.video],
    ['animation', message.animation],
    ['video_note', message.video_note],
    ['audio', message.audio],
    ['voice', message.voice],
    ['sticker', message.sticker],
    ['paid_media', message.paid_media],
  ];
  return mediaTypes.find(([, value]) => value != null)?.[0] || null;
}

function publicTelegramMessage(message) {
  const {
    telegram_file_id,
    telegram_file_name,
    file_size,
    vault_file_ref,
    file_download_error,
    attachment_download_status,
    attachment_download_attempts,
    attachment_download_next_attempt_at,
    attachment_download_started_at,
    file_download_pending,
    ...visibleMessage
  } = message;
  if (!telegram_file_id && !telegram_file_name && !vault_file_ref && !file_download_pending) {
    return { ...visibleMessage, body: presentTelegramBody(visibleMessage.body) };
  }
  return {
    ...visibleMessage,
    body: 'Telegram supports text messages only. This file was not processed; use the secure client portal for document uploads.',
    message_type: 'text',
  };
}

const TELEGRAM_READ_ONLY_METHODS = new Set(['getMe', 'getWebhookInfo']);
let inFlightTelegramStatusPromise = null;
let cachedBotUsername = '';

async function telegramCall(method, payload) {
  if (!botToken()) throw new Error('Telegram bot is not configured');
  const maxAttempts = TELEGRAM_READ_ONLY_METHODS.has(method) ? 2 : 1;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${botToken()}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000)
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) {
        const retryableStatus = response.status === 429 || response.status >= 500;
        const err = new Error(result.description || `Telegram API request failed (${response.status})`);
        if (retryableStatus && attempt < maxAttempts) {
          lastError = err;
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        throw err;
      }
      if (method === 'getMe' && result.result?.username) {
        cachedBotUsername = String(result.result.username).replace(/^@/, '');
      }
      return result.result;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      throw lastError;
    }
  }
  throw lastError;
}

async function fetchTelegramBotAndWebhookStatus() {
  if (inFlightTelegramStatusPromise) return inFlightTelegramStatusPromise;
  inFlightTelegramStatusPromise = (async () => {
    const bot = await telegramCall('getMe', {});
    const webhookInfo = await telegramCall('getWebhookInfo', {});
    return { bot, webhookInfo };
  })();
  try {
    return await inFlightTelegramStatusPromise;
  } finally {
    inFlightTelegramStatusPromise = null;
  }
}

function getClientPortalBaseUrl() {
  const configuredUrl = String(process.env.CLIENT_PORTAL_URL || '').trim();
  if (!configuredUrl) throw new Error('CLIENT_PORTAL_URL is not configured.');
  const portalUrl = new URL(configuredUrl);
  if (process.env.NODE_ENV === 'production' && portalUrl.protocol !== 'https:') {
    throw new Error('CLIENT_PORTAL_URL must use HTTPS in production.');
  }
  if (portalUrl.username || portalUrl.password || portalUrl.search || portalUrl.hash || portalUrl.pathname !== '/') {
    throw new Error('CLIENT_PORTAL_URL must be the website origin without a path or credentials.');
  }
  return `${portalUrl.origin}/portal`;
}

function getClientPortalLink(inviteToken) {
  return getClientPortalInvitationLink(inviteToken);
}

function createTelegramWelcome(clientName) {
  return [
    `Welcome to Orvexa, ${clientName}! Your private Telegram chat is connected.`,
    '',
    'Privacy reminder: use Telegram for ordinary messages and questions only. Do not send tax, financial, identity, or other sensitive documents here. Upload files only through your secure client portal.',
    '',
    'I will send your private client portal invitation in the next message.',
    'Use that portal for all document uploads.',
  ].join('\n');
}

function createTelegramPortalAccessMessage(portalAccountExists, portalLink) {
  return portalAccountExists
    ? [
      'Your Orvexa client portal account is already active.',
      `Open your secure portal here: ${portalLink}`,
      '',
      'Sign in with the email address and password you already created. Upload documents only through the secure portal.',
    ].join('\n')
    : [
      `Your secure client portal invitation is ready:\n${portalLink}`,
      '',
      'Open the link and use the same email address you gave your CA.',
      'Create a password the first time. On future visits, sign in with that email and password.',
      'Your invitation is private; do not forward it. If you lose access, contact your CA for a new invitation.',
      'Upload documents only through the secure portal. Do not send documents in Telegram.',
    ].join('\n');
}

function isUsablePortalInvite(invitation, client) {
  return Boolean(invitation)
    && !invitation.consumed_at
    && !invitation.revoked_at
    && new Date(invitation.expires_at).getTime() > Date.now()
    && String(invitation.invited_email || '').trim().toLowerCase() === String(client.email || '').trim().toLowerCase();
}

async function persistPortalInviteToken(invitationId, token) {
  const { error } = await supabase.from('client_portal_invites')
    .update({ token_ciphertext: encryptPortalInviteToken(token) })
    .eq('id', invitationId);
  if (error) throw error;
}

async function getOrCreateTelegramPortalInvite(client, { createdBy, preferredToken = null } = {}) {
  if (!client.email || client.status !== 'Active') {
    throw new Error('An active client email is required to create the secure portal invitation.');
  }
  const normalizedEmail = String(client.email).trim().toLowerCase();
  let invitation = null;
  let token = preferredToken;

  if (preferredToken) {
    const { data, error } = await supabase.from('client_portal_invites')
      .select('id,token_hash,token_ciphertext,invited_email,expires_at,consumed_at,revoked_at')
      .eq('token_hash', hashInviteToken(preferredToken))
      .maybeSingle();
    if (error) throw error;
    if (isUsablePortalInvite(data, client)) invitation = data;
    else if (data) token = null;
  }

  if (!invitation) {
    const { data: invitations, error } = await supabase.from('client_portal_invites')
      .select('id,token_hash,token_ciphertext,invited_email,expires_at,consumed_at,revoked_at')
      .eq('client_id', client.id)
      .eq('invited_email', normalizedEmail)
      .is('consumed_at', null)
      .is('revoked_at', null)
      .order('created_at', { ascending: false })
      .limit(10);
    if (error) throw error;
    invitation = (invitations || []).find((candidate) => isUsablePortalInvite(candidate, client)) || null;
  }

  if (invitation) {
    if (invitation.token_ciphertext) {
      try {
        const storedToken = decryptPortalInviteToken(invitation.token_ciphertext);
        if (hashInviteToken(storedToken) === invitation.token_hash) return storedToken;
        console.error('[Telegram] Stored portal invitation token did not match its database hash; rotating invitation.');
        token = null;
      } catch (error) {
        console.error('[Telegram] Could not decrypt the stored portal invitation; rotating invitation:', error.message);
        token = null;
      }
    } else if (preferredToken && hashInviteToken(preferredToken) === invitation.token_hash) {
      await persistPortalInviteToken(invitation.id, preferredToken);
      return preferredToken;
    }
  }

  token = token || crypto.randomBytes(32).toString('base64url');
  await createClientPortalInvite({
    clientId: client.id,
    email: normalizedEmail,
    createdBy: createdBy || client.user_id,
    token,
    storeEncryptedToken: true,
  });
  invalidateClientPortalAccessCache(client.id);
  return token;
}

const TELEGRAM_MESSAGE_COLUMNS = 'id,client_id,provider_message_id,provider_response_id,direction,chat_id,sender_user_id,body,message_type,delivery_status,approved_by,approved_at,created_at,is_read,read_at';

async function sendTrackedTelegramMessage({ client, chatId, providerMessageId, body, label }) {
  let { data: queuedMessage, error: queueError } = await supabase.from('telegram_messages')
    .insert({
      client_id: client.id,
      provider_message_id: providerMessageId,
      direction: 'outbound',
      chat_id: String(chatId),
      body: redactPortalInviteLinks(body),
      delivery_status: 'queued'
    })
    .select(TELEGRAM_MESSAGE_COLUMNS)
    .single();

  if (queueError?.code === '23505') {
    const existing = await supabase.from('telegram_messages')
      .select(TELEGRAM_MESSAGE_COLUMNS)
      .eq('provider_message_id', providerMessageId)
      .eq('direction', 'outbound')
      .single();
    if (existing.error) throw existing.error;
    queuedMessage = existing.data;
    if (queuedMessage.delivery_status === 'sent') return;
    if (queuedMessage.delivery_status !== 'failed') {
      throw new Error(`${label} is already queued for delivery; retry the Telegram update.`);
    }
  } else if (queueError) {
    throw queueError;
  }

  try {
    const sent = await telegramCall('sendMessage', { chat_id: chatId, text: body });
    const { error: updateError } = await supabase.from('telegram_messages')
      .update({ delivery_status: 'sent', provider_response_id: String(sent.message_id), sender_user_id: String(sent.from?.id || '') })
      .eq('provider_message_id', providerMessageId)
      .eq('direction', 'outbound');
    if (updateError) console.error(`[Telegram] ${label} was sent but its delivery status could not be saved:`, updateError.message);
  } catch (error) {
    const { error: statusError } = await supabase.from('telegram_messages')
      .update({ delivery_status: 'failed' })
      .eq('provider_message_id', providerMessageId)
      .eq('direction', 'outbound');
    if (statusError) console.error(`[Telegram] ${label} failure status could not be saved:`, statusError.message);
    throw error;
  }
}

async function notifyClientPortalEmailChanged(client, { previousEmail, updatedEmail, invitationId, invitationLink }) {
  if (!client.telegram_chat_id) {
    return { sent: false, reason: 'telegram_not_linked' };
  }
  if (!updatedEmail || !invitationId || !invitationLink) {
    throw new Error('An updated email and fresh portal invitation are required for Telegram notification.');
  }
  if (!botToken()) throw new Error('Telegram bot is not configured.');

  const body = [
    'Important: your CA updated the email address for your Orvexa client portal.',
    `Previous email: ${previousEmail || 'Not set'}`,
    `New portal email: ${updatedEmail}`,
    '',
    'Your previous portal login has been disconnected and can no longer access this client portal. Your existing documents remain safely attached to your client record.',
    '',
    'Create a new portal account using the new email address above and choose a new password:',
    invitationLink,
    '',
    'This is a private, single-use invitation that expires in 30 days. After creating your account, sign in with the new email and password whenever you upload documents. Do not forward this link.',
  ].join('\n');

  await sendTrackedTelegramMessage({
    client,
    chatId: client.telegram_chat_id,
    providerMessageId: `taxflow:portal-email-change:${client.id}:${invitationId}`,
    body,
    label: 'Client portal email-change notification',
  });
  return { sent: true };
}

async function sendScheduledTelegramReminder(client, schedule) {
  if (client.status !== 'Active' || !client.telegram_chat_id) {
    throw new Error('The client is inactive or has no linked Telegram chat.');
  }
  const hasPortalAccount = await hasActiveClientPortalAccount(client);
  const portalLink = hasPortalAccount
    ? getClientPortalBaseUrl()
    : getClientPortalLink(await getOrCreateTelegramPortalInvite(client, { createdBy: schedule.owner_user_id }));
  const replacements = {
    name: String(client.name || 'there'),
    portalLink,
    period: new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: schedule.timezone_name }).format(new Date()),
    due: 'as soon as possible',
    filing: 'your upcoming filing',
    doc: 'requested documents',
  };
  let body = String(schedule.message_body || '').replace(/\{(\w+)\}/g, (_match, key) => replacements[key] || '');
  if (!body.includes(portalLink)) {
    body = `${body.trim()}\n\nUpload your documents through your secure client portal: ${portalLink}`;
  }
  if (!hasPortalAccount) {
    body = `${body.trim()}\n\nYour portal account is not set up yet. Create it with the email address registered with your CA, then sign in to upload your requested documents.`;
  }
  const providerMessageId = `taxflow:schedule:${schedule.id}:${schedule.occurrence_count || 0}`;
  await sendTrackedTelegramMessage({
    client,
    chatId: client.telegram_chat_id,
    providerMessageId,
    body,
    label: 'Scheduled Telegram reminder',
  });
}

async function isTelegramMessageSent(providerMessageId) {
  const { data, error } = await supabase.from('telegram_messages')
    .select('delivery_status')
    .eq('provider_message_id', providerMessageId)
    .eq('direction', 'outbound')
    .maybeSingle();
  if (error) throw error;
  return data?.delivery_status === 'sent';
}

async function hasActiveClientPortalAccount(client) {
  const { data: access, error } = await supabase.from('client_portal_access')
    .select('active,user_id,invited_email')
    .eq('client_id', client.id)
    .maybeSingle();
  if (error) throw error;
  if (!access?.active || !access.user_id) return false;
  const { data: authData, error: authError } = await supabase.auth.admin.getUserById(access.user_id);
  if (authError) throw authError;
  return Boolean(
    isClientAccount(authData?.user)
    && String(access.invited_email || '').trim().toLowerCase() === String(client.email || '').trim().toLowerCase()
    && String(authData.user.email || '').trim().toLowerCase() === String(client.email || '').trim().toLowerCase()
  );
}

async function sendClientPortalAccessMessage(client, createdBy, requestId) {
  if (!client?.telegram_chat_id) {
    throw Object.assign(new Error('Link delivery requires a linked Telegram chat for this client.'), { status: 422 });
  }
  const portalAccountExists = await hasActiveClientPortalAccount(client);
  const portalLink = portalAccountExists
    ? getClientPortalBaseUrl()
    : getClientPortalLink(await getOrCreateTelegramPortalInvite(client, { createdBy }));
  const providerMessageId = `taxflow:portal-access:${client.id}:${String(requestId || crypto.randomUUID())}`;
  await sendTrackedTelegramMessage({
    client,
    chatId: client.telegram_chat_id,
    providerMessageId,
    body: createTelegramPortalAccessMessage(portalAccountExists, portalLink),
    label: 'Client portal link delivery',
  });
  return { accountCreated: portalAccountExists, link: portalLink };
}

async function sendTelegramMediaPrivacyReply(client, chatId, update) {
  const mediaGroupId = String(update.message?.media_group_id || '').trim();
  const updateId = mediaGroupId
    ? `album:${mediaGroupId}`
    : Number.isSafeInteger(update.update_id)
      ? String(update.update_id)
      : `${String(chatId)}:${String(update.message?.message_id || 'unknown')}`;
  const providerMessageId = `taxflow:media-privacy:${client.id}:${updateId}`;
  if (await isTelegramMessageSent(providerMessageId)) return;
  const portalAccountExists = await hasActiveClientPortalAccount(client);
  const portalLink = portalAccountExists
    ? getClientPortalBaseUrl()
    : getClientPortalLink(await getOrCreateTelegramPortalInvite(client, { createdBy: client.user_id }));
  const body = [
    'For your privacy and security, please do not send documents, photos, or files in Telegram.',
    'The Orvexa bot does not download or process media sent here.',
    'Upload them only through your private Orvexa Client Portal:',
    portalLink,
    '',
    portalAccountExists
      ? 'Sign in with the email address and password you already created for your portal account. Use the portal whenever you need to upload files.'
      : 'First visit: create your account using the email address registered with your CA and set a password. Sign in with that email and password on future visits. Sign in to the portal whenever you need to upload files.',
    ...(!portalAccountExists ? ['This invitation is private; please do not forward it.'] : []),
  ].join('\n');
  await sendTrackedTelegramMessage({
    client,
    chatId,
    providerMessageId,
    body,
    label: 'Telegram file privacy reply',
  });
}

async function sendTelegramWelcome(client, chatId, telegramToken, createdBy) {
  const portalAccountExists = await hasActiveClientPortalAccount(client);
  const portalInviteToken = portalAccountExists ? null : await getOrCreateTelegramPortalInvite(client, {
      createdBy,
      preferredToken: deriveTelegramPortalInviteToken(telegramToken),
    });
  const portalLink = portalAccountExists ? getClientPortalBaseUrl() : getClientPortalLink(portalInviteToken);
  const invitationMessageId = portalAccountExists
    ? `taxflow:portal-access:${client.id}:${chatId}`
    : portalInvitationMessageId(client.id, chatId, portalInviteToken);
  if (await isTelegramMessageSent(invitationMessageId)) return;

  await sendTrackedTelegramMessage({
    client,
    chatId,
    providerMessageId: `taxflow:welcome:${client.id}:${chatId}`,
    body: createTelegramWelcome(client.name),
    label: 'Welcome message',
  });
  await sendTrackedTelegramMessage({
    client,
    chatId,
    providerMessageId: invitationMessageId,
    body: createTelegramPortalAccessMessage(portalAccountExists, portalLink),
    label: 'Portal invitation message',
  });
}

function expectedWebhookUrl() {
  if (!webhookAutoConfigureEnabled()) {
    const relayUrl = String(process.env.TELEGRAM_WEBHOOK_RELAY_URL || '').trim();
    if (relayUrl) {
      try {
        const parsed = new URL(relayUrl);
        if (parsed.protocol === 'https:' && parsed.pathname === '/telegram/webhook' && !parsed.search
          && !parsed.hash && !parsed.username && !parsed.password) {
          return parsed.toString().replace(/\/+$/, '');
        }
      } catch {
        return null;
      }
      return null;
    }
  }
  const publicUrl = String(process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  return publicUrl ? `${publicUrl}/api/v1/telegram/webhook` : null;
}

async function configureWebhook() {
  if (!webhookAutoConfigureEnabled()) {
    console.log('[Telegram] Webhook auto-configuration is disabled; the registered Telegram webhook was left unchanged.');
    return { configured: false, reason: 'auto_configuration_disabled' };
  }
  const webhookUrl = expectedWebhookUrl();
  if (!webhookUrl) {
    console.warn('[Telegram] Webhook auto-configuration skipped: PUBLIC_URL/RENDER_EXTERNAL_URL is not set.');
    return { configured: false, reason: 'public_url_missing' };
  }
  if (!/^https:\/\//i.test(webhookUrl)) throw new Error('Telegram webhook public URL must use HTTPS');
  if (!webhookSecret()) throw new Error('TELEGRAM_WEBHOOK_SECRET must be configured before enabling the Telegram webhook.');
  await telegramCall('setWebhook', { url: webhookUrl, ...(webhookSecret() ? { secret_token: webhookSecret() } : {}), allowed_updates: ['message', 'edited_message'] });
  console.log(`[Telegram] Webhook configured: ${webhookUrl}`);
  return { configured: true, webhookUrl };
}

router.get('/status', requireAuth, async (_req, res) => {
  const warnings = [];
  let bot;
  let webhookInfo = null;
  let telegramSchemaReady = false;
  try {
    ({ bot, webhookInfo } = await fetchTelegramBotAndWebhookStatus());
  } catch (error) {
    console.error('[Telegram] Status check failed:', error.message);
    return res.status(503).json({ success: false, connected: false, message: error.message });
  }

  const targetWebhookUrl = expectedWebhookUrl();
  const webhookIngress = webhookAutoConfigureEnabled()
    ? 'direct'
    : process.env.TELEGRAM_WEBHOOK_RELAY_URL ? 'relay' : 'unconfigured';
  if (!isConnected || !supabase) {
    warnings.push('This backend is not connected to Supabase. Telegram messages cannot be saved.');
  } else {
    try {
      const [
        { error: messagesSchemaError },
        { error: linkTokensSchemaError },
      ] = await Promise.all([
        supabase.from('telegram_messages')
          .select('id,body')
          .limit(1),
        supabase.from('telegram_link_tokens').select('id').limit(1),
      ]);
      telegramSchemaReady = !messagesSchemaError && !linkTokensSchemaError;
      if (!telegramSchemaReady) {
        if (messagesSchemaError) {
          console.error('[Telegram] telegram_messages schema check failed:', messagesSchemaError.message);
          warnings.push(databaseSetupWarning('telegram_messages', messagesSchemaError));
        }
        if (linkTokensSchemaError) {
          console.error('[Telegram] telegram_link_tokens schema check failed:', linkTokensSchemaError.message);
          warnings.push(databaseSetupWarning('telegram_link_tokens', linkTokensSchemaError));
        }
      }
    } catch (error) {
      console.error('[Telegram] Runtime database schema check failed:', error.message);
      warnings.push('The backend could not check its Telegram database schema. Verify the Supabase connection and service-role credentials, then retry.');
    }
  }

  if (!webhookInfo?.url) {
    warnings.push('No Telegram webhook is currently registered for this bot.');
  } else if (targetWebhookUrl && webhookInfo.url.replace(/\/+$/, '') !== targetWebhookUrl) {
    warnings.push('Telegram is delivering updates to a different service than this backend. Check the webhook URL and ensure only the intended Render service configures this bot.');
  }
  const recentWebhookError = getRecentWebhookError(webhookInfo);
  if (recentWebhookError) {
    const when = recentWebhookError.occurredAt ? ` at ${recentWebhookError.occurredAt}` : '';
    warnings.push(`Telegram reported a webhook delivery error${when}: ${recentWebhookError.message}`);
  }
  if (!targetWebhookUrl) {
    warnings.push(webhookIngress === 'relay'
      ? 'TELEGRAM_WEBHOOK_RELAY_URL is invalid. Set it to the relay service HTTPS URL ending in /telegram/webhook.'
      : 'Set PUBLIC_URL on the direct webhook service, or configure TELEGRAM_WEBHOOK_RELAY_URL when using the separate relay service.');
  }

  return res.json({
    success: true,
    connected: true,
    bot: { id: bot.id, username: bot.username, name: bot.first_name },
    diagnostics: {
      expectedWebhookUrl: targetWebhookUrl,
      webhookUrl: webhookInfo?.url || null,
      webhookMatchesThisService: targetWebhookUrl
        ? webhookInfo?.url?.replace(/\/+$/, '') === targetWebhookUrl
        : null,
      webhookPendingUpdates: Number(webhookInfo?.pending_update_count || 0),
      webhookLastError: recentWebhookError?.message || null,
      webhookLastErrorAt: recentWebhookError?.occurredAt || null,
      telegramSchemaReady,
      webhookAutoConfigureEnabled: webhookAutoConfigureEnabled(),
      webhookIngress,
      warnings
    }
  });
});

router.post('/clients/:clientId/link', requireAuth, async (req, res) => {
  try {
    if (!isConnected || !(await assertOwnedClient(req.user.id, req.params.clientId))) return res.status(404).json({ success: false, message: 'Client not found.' });
    const { data: client, error: clientError } = await supabase.from('clients')
      .select('id,email,status')
      .eq('id', req.params.clientId)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (clientError) throw clientError;
    if (!client) return res.status(404).json({ success: false, message: 'Client not found.' });
    if (client.status !== 'Active') return res.status(422).json({ success: false, message: 'Only active clients can be connected to Telegram.' });
    const clientEmail = String(client.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail) || clientEmail.length > 254) {
      return res.status(422).json({ success: false, message: 'Add a valid client email address before creating their secure portal invitation.' });
    }
    let username = botUsername();
    if (!username) {
      try {
        username = String((await telegramCall('getMe', {})).username || '').replace(/^@/, '');
      } catch (botError) {
        if (cachedBotUsername) {
          console.warn('[Telegram] getMe failed during link creation; using cached bot username:', botError.message);
          username = cachedBotUsername;
        } else {
          return res.status(503).json({
            success: false,
            message: 'Telegram bot is not configured or temporarily unavailable. Please try again shortly.',
          });
        }
      }
    }
    if (!username) {
      return res.status(503).json({
        success: false,
        message: 'Telegram bot username could not be resolved. Set TELEGRAM_BOT_USERNAME or check TELEGRAM_BOT_TOKEN.',
      });
    }
    const raw = crypto.randomBytes(32).toString('base64url');
    const portalInviteToken = deriveTelegramPortalInviteToken(raw);
    getClientPortalLink(portalInviteToken);
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const telegramTokenHash = hash(raw);
    const { error } = await supabase.from('telegram_link_tokens').insert({ client_id: req.params.clientId, token_hash: telegramTokenHash, expires_at: expiresAt, created_by: req.user.id });
    if (error) throw error;
    return res.status(201).json({ success: true, link: `https://t.me/${username}?start=${encodeURIComponent(raw)}`, expiresAt });
  } catch (error) {
    console.error('[Telegram] Could not create a client connection invitation:', error.message);
    if (isMissingDatabaseSchema(error)) {
      const missingTable = getMissingDatabaseTable(error);
      const missingColumn = getMissingDatabaseColumn(error);
      return res.status(503).json({
        success: false,
        message: missingColumn
          ? `Database column public.${missingColumn.table}.${missingColumn.column} is missing. Apply the Telegram setup migrations to the Supabase project used by this backend, then retry.`
          : missingTable
            ? `Required database table public.${missingTable} is missing. Apply the Telegram setup migrations to the Supabase project used by this backend, then retry.`
            : 'A required Telegram database table or column is missing. Apply the Telegram setup migrations to the Supabase project used by this backend, then retry.',
      });
    }
    if (String(error.code || '') === '42501') {
      return res.status(503).json({
        success: false,
        message: 'The backend database role cannot access a required Telegram table. Verify that SUPABASE_SECRET_KEY belongs to the Supabase project configured by this backend.',
      });
    }
    if (/CLIENT_PORTAL_URL|Portal invitation signing is not configured/i.test(String(error.message || ''))) {
      return res.status(503).json({
        success: false,
        message: 'Secure client invitations are not configured. Set CLIENT_PORTAL_URL and SUPABASE_SECRET_KEY on the backend, then retry.',
      });
    }
    return res.status(500).json({ success: false, message: 'Could not create the secure client connection invitation. Please try again.' });
  }
});

router.get('/search', requireAuth, async (req, res) => {
  try {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (query.length < 2 || query.length > 100) {
      return res.status(400).json({ success: false, message: 'Search text must be between 2 and 100 characters.' });
    }
    if (!isConnected) return res.json({ success: true, source: 'demo', data: [] });

    const { data: clients, error: clientsError } = await supabase
      .from('clients')
      .select('id, name')
      .eq('user_id', req.user.id)
      .limit(1000);
    if (clientsError) throw clientsError;
    const clientNames = new Map((clients || []).map((client) => [client.id, client.name]));
    if (!clientNames.size) return res.json({ success: true, source: 'supabase', data: [] });

    const escapedQuery = query.replace(/[\\%_]/g, '\\$&');
    const { data: messages, error } = await supabase
      .from('telegram_messages')
      .select('id, client_id, body, created_at')
      .in('client_id', Array.from(clientNames.keys()))
      .ilike('body', `%${escapedQuery}%`)
      .order('created_at', { ascending: false })
      .limit(10);
    if (error) throw error;

    return res.json({
      success: true,
      source: 'supabase',
      data: (messages || []).map((message) => ({
        id: message.id,
        clientId: message.client_id,
        clientName: clientNames.get(message.client_id),
        body: message.body || '',
        createdAt: message.created_at
      }))
    });
  } catch (error) {
    console.error('[Telegram] Global message search failed:', error);
    return res.status(500).json({ success: false, message: 'Telegram conversations could not be searched.' });
  }
});

router.get('/unread', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const now = Date.now();
  let cached = telegramUnreadCache.get(userId);
  if (cached && now - cached.cachedAt < TELEGRAM_UNREAD_CACHE_TTL_MS) {
    return res.json({ success: true, ...cached.value, cached: true, degraded: false });
  }
  if (cached?.pending) {
    const result = await cached.pending;
    return res.json({ success: true, ...result, cached: true, degraded: Boolean(result.degraded) });
  }

  const pending = (async () => {
  try {
    if (!isConnected) throw new Error('Telegram unread counts are unavailable while the database is disconnected.');
    const { data: unreadRows, error } = await runWithSupabaseSource('route:telegram-unread', () => supabase.rpc('get_telegram_unread_counts', { p_user_id: userId }));
    if (error) throw error;

    const counts = {};
    let total = 0;
    (unreadRows || []).forEach((row) => {
      const count = Number(row.unread_count) || 0;
      counts[row.client_id] = count;
      total += count;
    });

    const value = { counts, total, available: true, degraded: false };
    telegramUnreadCache.set(userId, { cachedAt: Date.now(), value });
    return value;
  } catch (error) {
    const previous = telegramUnreadCache.get(userId);
    if (previous?.value && Date.now() - previous.cachedAt <= TELEGRAM_UNREAD_STALE_TTL_MS) {
      return { ...previous.value, available: true, degraded: true };
    }
    console.error('[Telegram] Unread counts unavailable:', error.message);
    return { counts: null, total: null, available: false, degraded: true };
  } finally {
    const current = telegramUnreadCache.get(userId);
    if (current?.pending === pending) {
      if (current.value) telegramUnreadCache.set(userId, { value: current.value, cachedAt: current.cachedAt });
      else telegramUnreadCache.delete(userId);
    }
  }
  })();
  telegramUnreadCache.set(userId, { ...(cached?.value ? { value: cached.value, cachedAt: cached.cachedAt } : {}), pending });
  const result = await pending;
  // Keep a strictly bounded LRU cache; user IDs are trusted auth identities and are never logged.
  if (telegramUnreadCache.size > TELEGRAM_CACHE_MAX_ENTRIES) {
    for (const [key, entry] of telegramUnreadCache) {
      if (telegramUnreadCache.size <= TELEGRAM_CACHE_MAX_ENTRIES) break;
      if (!entry.pending) telegramUnreadCache.delete(key);
    }
  }
  return res.json({ success: true, ...result, cached: false });
});

router.get('/previews', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const now = Date.now();
  const cached = telegramPreviewsCache.get(userId);
  if (cached && cached.value && now - cached.cachedAt < TELEGRAM_PREVIEWS_CACHE_TTL_MS) {
    telegramPreviewsCache.delete(userId);
    telegramPreviewsCache.set(userId, cached);
    return res.json({ success: true, data: cached.value, cached: true });
  }
  if (cached?.pending) {
    try {
      const data = await cached.pending;
      return res.json({ success: true, data, cached: true });
    } catch {
      return res.status(503).json({ success: false, message: 'Telegram previews are temporarily unavailable.' });
    }
  }

  const pending = (async () => {
    if (!isConnected) return {};
    const { data: rpcRows, error: rpcError } = await supabase.rpc('get_telegram_client_previews', {
      p_user_id: userId,
      p_limit: 200,
    });
    if (rpcError || !Array.isArray(rpcRows)) {
      console.error('[Telegram] /previews RPC failed; refusing per-client query fallback:', rpcError?.message || 'invalid RPC result');
      throw rpcError || new Error('invalid RPC result');
    }
    const data = {};
    for (const row of rpcRows) {
      if (row?.client_id) data[row.client_id] = row;
    }
    return data;
  })();

  telegramPreviewsCache.set(userId, { pending });
  try {
    const data = await pending;
    if (telegramPreviewsCache.size > TELEGRAM_CACHE_MAX_ENTRIES) {
      const oldestKey = telegramPreviewsCache.keys().next().value;
      if (oldestKey) telegramPreviewsCache.delete(oldestKey);
    }
    telegramPreviewsCache.set(userId, { value: data, cachedAt: Date.now() });
    return res.json({ success: true, data });
  } catch {
    telegramPreviewsCache.delete(userId);
    return res.status(503).json({ success: false, message: 'Telegram previews are temporarily unavailable.' });
  }
});

router.post('/clients/:clientId/read', requireAuth, async (req, res) => {
  try {
    if (!isConnected || !(await assertOwnedClient(req.user.id, req.params.clientId))) return res.status(404).json({ success: false, message: 'Client not found.' });
    const { error } = await supabase.from('telegram_messages')
      .update({ is_read: true, read_at: new Date().toISOString() })
      .eq('client_id', req.params.clientId)
      .eq('direction', 'inbound')
      .eq('is_read', false);
    if (error) throw error;
    return res.json({ success: true });
  } catch (error) {
    console.error('[Telegram] mark-read failed:', error.message);
    return res.status(500).json({ success: false, message: 'Telegram messages could not be marked as read.' });
  }
});

router.get('/clients/:clientId/messages', requireAuth, async (req, res) => {
  try {
    if (!isConnected) return res.status(404).json({ success: false, message: 'Client not found.' });
    // Single ownership + client fetch instead of calling assertOwnedClient and re-fetching the same row.
    const { data: client, error: clientError } = await supabase
      .from('clients')
      .select('id,name,telegram_chat_id')
      .eq('id', req.params.clientId)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (clientError) throw clientError;
    if (!client) return res.status(404).json({ success: false, message: 'Client not found.' });

    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200);
    const { data, error } = await supabase.from('telegram_messages').select(TELEGRAM_MESSAGE_COLUMNS)
      .eq('client_id', req.params.clientId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit);
    if (error) throw error;

    const messages = (data || []).reverse();

    return res.json({
      success: true,
      linked: Boolean(client?.telegram_chat_id),
      data: messages.map(publicTelegramMessage)
    });
  } catch (error) {
    console.error('[Telegram] message list failed:', error.message);
    return res.status(500).json({ success: false, message: 'Telegram messages could not be loaded.' });
  }
});

router.post('/clients/:clientId/messages/:messageId/download', requireAuth, (_req, res) => {
  return res.status(410).json({
    success: false,
    message: 'Telegram file downloads are disabled. Ask the client to upload documents through the secure client portal.'
  });
});

router.post('/send', requireAuth, async (req, res) => {
  try {
    const { clientId, message, approved, requestId } = req.body || {};
    if (!clientId || typeof message !== 'string' || !message.trim() || message.length > 4096) return res.status(400).json({ success: false, message: 'clientId and a message between 1 and 4096 characters are required.' });
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(requestId || ''))) return res.status(400).json({ success: false, message: 'A valid requestId is required.' });
    if (approved !== true) return res.status(422).json({ success: false, message: 'Explicit message approval is required.' });
    if (!isConnected || !(await assertOwnedClient(req.user.id, clientId))) return res.status(404).json({ success: false, message: 'Client not found.' });
    const { data: client, error: clientError } = await supabase.from('clients').select('id,telegram_chat_id').eq('id', clientId).eq('user_id', req.user.id).single();
    if (clientError) throw clientError;
    if (!client.telegram_chat_id) return res.status(422).json({ success: false, message: 'This client has not linked Telegram.' });
    const providerMessageId = `taxflow:${requestId}`;
    const { data: queuedMessage, error: queueError } = await supabase.from('telegram_messages')
      .insert({ client_id: clientId, provider_message_id: providerMessageId, direction: 'outbound', chat_id: String(client.telegram_chat_id), body: redactPortalInviteLinks(message.trim()), delivery_status: 'queued', approved_by: req.user.id, approved_at: new Date().toISOString() })
      .select(TELEGRAM_MESSAGE_COLUMNS)
      .single();
    if (queueError?.code === '23505') return res.status(409).json({ success: false, message: 'This message request has already been processed.' });
    if (queueError) throw queueError;
    try {
      const sent = await telegramCall('sendMessage', { chat_id: client.telegram_chat_id, text: message.trim() });
      const sentFields = { delivery_status: 'sent', provider_response_id: String(sent.message_id), sender_user_id: String(sent.from?.id || '') };
      const { data: sentMessage, error: updateError } = await supabase.from('telegram_messages')
        .update(sentFields)
        .eq('provider_message_id', providerMessageId)
        .eq('direction', 'outbound')
        .select(TELEGRAM_MESSAGE_COLUMNS)
        .single();
      if (updateError) {
        console.error('[Telegram] sent message status persistence failed:', updateError.message);
        return res.json({
          success: true,
          data: { ...queuedMessage, ...sentFields },
          warning: 'delivery_status_persistence_failed'
        });
      }
      return res.json({ success: true, data: sentMessage });
    } catch (error) {
      await supabase.from('telegram_messages').update({ delivery_status: 'failed' }).eq('provider_message_id', providerMessageId).eq('direction', 'outbound');
      throw error;
    }
  } catch (error) {
    console.error('[Telegram] send failed:', error.message);
    return res.status(500).json({ success: false, message: 'The Telegram message could not be sent.' });
  }
});

const TELEGRAM_EDIT_WINDOW_MS = 48 * 60 * 60 * 1000;

router.patch('/clients/:clientId/messages/:messageId', requireAuth, async (req, res) => {
  try {
    const { clientId, messageId } = req.params;
    const { message } = req.body || {};
    const trimmed = typeof message === 'string' ? message.trim() : '';
    if (!trimmed || trimmed.length > 4096) {
      return res.status(400).json({ success: false, message: 'Message must be between 1 and 4096 characters.' });
    }
    if (!isConnected || !(await assertOwnedClient(req.user.id, clientId))) {
      return res.status(404).json({ success: false, message: 'Client not found.' });
    }
    const { data: existing, error: fetchError } = await supabase
      .from('telegram_messages')
      .select(TELEGRAM_MESSAGE_COLUMNS)
      .eq('id', messageId)
      .eq('client_id', clientId)
      .maybeSingle();
    if (fetchError) throw fetchError;
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Message not found.' });
    }
    if (existing.direction !== 'outbound' || existing.delivery_status !== 'sent' || existing.message_type !== 'text' || !existing.provider_response_id) {
      return res.status(422).json({ success: false, message: 'Only sent outbound text messages can be edited.' });
    }
    const createdAtMs = new Date(existing.created_at).getTime();
    if (!Number.isFinite(createdAtMs) || Date.now() - createdAtMs > TELEGRAM_EDIT_WINDOW_MS) {
      return res.status(422).json({ success: false, message: 'Telegram allows editing sent messages only within 48 hours.' });
    }
    const { data: newerInbound, error: inboundError } = await supabase
      .from('telegram_messages')
      .select('id')
      .eq('client_id', clientId)
      .eq('direction', 'inbound')
      .gt('created_at', existing.created_at)
      .limit(1);
    if (inboundError) throw inboundError;
    if (Array.isArray(newerInbound) && newerInbound.length > 0) {
      return res.status(422).json({ success: false, message: 'This message can no longer be edited because the client has already replied.' });
    }

    try {
      await telegramCall('editMessageText', {
        chat_id: existing.chat_id,
        message_id: Number(existing.provider_response_id),
        text: trimmed,
      });
    } catch (tgError) {
      const msg = String(tgError?.message || '');
      if (!/message is not modified/i.test(msg)) {
        if (/message can't be edited|message to edit not found|too old/i.test(msg)) {
          return res.status(422).json({ success: false, message: 'Telegram no longer allows editing this message.' });
        }
        throw tgError;
      }
    }

    const { data: updated, error: updateError } = await supabase
      .from('telegram_messages')
      .update({ body: redactPortalInviteLinks(trimmed) })
      .eq('id', messageId)
      .eq('client_id', clientId)
      .select(TELEGRAM_MESSAGE_COLUMNS)
      .single();
    if (updateError) throw updateError;
    return res.json({ success: true, data: updated });
  } catch (error) {
    console.error('[Telegram] edit failed:', error.message);
    return res.status(500).json({ success: false, message: 'The Telegram message could not be edited.' });
  }
});

router.delete('/clients/:clientId/messages/:messageId', requireAuth, async (req, res) => {
  try {
    const { clientId, messageId } = req.params;
    const localOnly = req.query.scope === 'local';
    if (!isConnected || !(await assertOwnedClient(req.user.id, clientId))) {
      return res.status(404).json({ success: false, message: 'Client not found.' });
    }
    const { data: existing, error: fetchError } = await supabase
      .from('telegram_messages')
      .select(TELEGRAM_MESSAGE_COLUMNS)
      .eq('id', messageId)
      .eq('client_id', clientId)
      .maybeSingle();
    if (fetchError) throw fetchError;
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Message not found.' });
    }

    let unsentFromTelegram = false;
    const isSentOutbound = existing.direction === 'outbound'
      && existing.delivery_status === 'sent'
      && Boolean(existing.provider_response_id);

    if (isSentOutbound && !localOnly) {
      const createdAtMs = new Date(existing.created_at).getTime();
      if (!Number.isFinite(createdAtMs) || Date.now() - createdAtMs > TELEGRAM_EDIT_WINDOW_MS) {
        return res.status(422).json({ success: false, message: 'Telegram allows unsending sent messages only within 48 hours.' });
      }
      try {
        await telegramCall('deleteMessage', {
          chat_id: existing.chat_id,
          message_id: Number(existing.provider_response_id),
        });
        unsentFromTelegram = true;
      } catch (tgError) {
        const msg = String(tgError?.message || '');
        if (!/message to delete not found/i.test(msg)) {
          if (/message can't be deleted|too old/i.test(msg)) {
            return res.status(422).json({ success: false, message: 'Telegram no longer allows unsending this message.' });
          }
          throw tgError;
        }
      }
    }

    const { error: deleteError } = await supabase
      .from('telegram_messages')
      .delete()
      .eq('id', messageId)
      .eq('client_id', clientId);
    if (deleteError) throw deleteError;

    return res.json({ success: true, data: { id: messageId, unsentFromTelegram } });
  } catch (error) {
    console.error('[Telegram] delete failed:', error.message);
    return res.status(500).json({ success: false, message: 'The Telegram message could not be deleted.' });
  }
});

router.post('/clients/:clientId/send-file', requireAuth, (_req, res) => {
  return res.status(410).json({
    success: false,
    message: 'Sending files through Telegram is disabled. Use the secure client portal for document sharing.'
  });
});

router.post('/webhook', express.json({ limit: '2mb' }), async (req, res) => {
  if (!webhookSecret()) {
    console.error('[Telegram] Webhook request rejected: TELEGRAM_WEBHOOK_SECRET is not configured.');
    return res.status(503).json({ ok: false, message: 'Telegram webhook is not configured.' });
  }
  if (!secretMatches(req.headers['x-telegram-bot-api-secret-token'], webhookSecret())) return res.sendStatus(401);
  const update = req.body || {};
  const message = update.message || update.edited_message;
  const mediaType = update.message ? getTelegramMediaMessageType(update.message) : null;
  if (!mediaType && message && typeof message.text !== 'string') {
    return res.status(200).json({ ok: true, ignored: true, reason: 'text_messages_only' });
  }
  if (!isConnected || !supabase) {
    console.error('[Telegram] Webhook request rejected: Supabase is not configured.');
    return res.status(503).json({ ok: false, message: 'Message storage is unavailable; Telegram should retry this update.' });
  }

  try {
    if (!message?.chat?.id) return res.status(200).json({ ok: true, ignored: true });
    if (mediaType) {
      if (message.chat.type !== 'private') {
        return res.status(200).json({ ok: true, ignored: true, reason: 'private_chat_required' });
      }
      const { data: client, error: clientError } = await supabase.from('clients')
        .select('id,name,email,status,user_id,telegram_user_id')
        .eq('telegram_chat_id', String(message.chat.id))
        .maybeSingle();
      if (clientError) throw clientError;
      if (!client || client.status !== 'Active') {
        return res.status(200).json({ ok: true, ignored: true, reason: 'linked_active_client_required' });
      }
      if (client.telegram_user_id && String(client.telegram_user_id) !== String(message.from?.id || '')) {
        return res.status(200).json({ ok: true, ignored: true, reason: 'linked_user_mismatch' });
      }
      await sendTelegramMediaPrivacyReply(client, message.chat.id, update);
      return res.status(200).json({ ok: true, media_rejected: true });
    }
    const text = typeof message.text === 'string' ? message.text.trim() : '';
    if (text.startsWith('/start')) {
      const token = text.replace(/^\/start(?:@[^\s]+)?\s*/i, '').trim();
      if (!token || message.chat.type !== 'private') return res.status(200).json({ ok: true, ignored: true });
      const { data: link, error: linkLookupError } = await supabase.from('telegram_link_tokens')
        .select('id,client_id,created_by,consumed_at,expires_at')
        .eq('token_hash', hash(token))
        .maybeSingle();
      if (linkLookupError) throw linkLookupError;
      if (!link) return res.status(200).json({ ok: true, ignored: true });
      const { data: client, error: clientLookupError } = await supabase.from('clients')
        .select('id,name,email,status,telegram_chat_id,telegram_user_id')
        .eq('id', link.client_id)
        .single();
      if (clientLookupError) throw clientLookupError;
      if (!client) return res.status(200).json({ ok: true, ignored: true });
      const telegramUserId = message.from?.id ? String(message.from.id) : null;
      if (link.consumed_at) {
        if (
          String(client.telegram_chat_id || '') === String(message.chat.id)
          && String(client.telegram_user_id || '') === String(telegramUserId || '')
        ) {
          await sendTelegramWelcome(client, message.chat.id, token, link.created_by);
          return res.status(200).json({ ok: true, duplicate: true });
        }
        return res.status(200).json({ ok: true, ignored: true });
      }
      if (!link.expires_at || new Date(link.expires_at).getTime() <= Date.now()) {
        return res.status(200).json({ ok: true, ignored: true });
      }
      const { data: consumed, error: consumeError } = await supabase.from('telegram_link_tokens').update({ consumed_at: new Date().toISOString() }).eq('id', link.id).is('consumed_at', null).select('id').maybeSingle();
      if (consumeError) throw consumeError;
      if (!consumed) return res.status(200).json({ ok: true, ignored: true });
      const { error: linkError } = await supabase.from('clients').update({ telegram_user_id: telegramUserId, telegram_chat_id: String(message.chat.id), telegram_linked_at: new Date().toISOString() }).eq('id', client.id);
      if (linkError) {
        const { error: restoreError } = await supabase.from('telegram_link_tokens').update({ consumed_at: null }).eq('id', link.id);
        if (restoreError) console.error('[Telegram] failed to restore consumed link token:', restoreError.message);
        throw linkError;
      }
      invalidateClientPortalAccessCache(client.id);
      await sendTelegramWelcome(client, message.chat.id, token, link.created_by);
      return res.status(200).json({ ok: true });
    }
    if (message.chat.type !== 'private') {
      console.warn(`[Telegram] Ignored message ${message.message_id} from unsupported ${message.chat.type} chat ${message.chat.id}.`);
      return res.status(200).json({ ok: true, ignored: true, reason: 'private_chat_required' });
    }
    const { data: client, error: clientError } = await supabase.from('clients').select('id,name,user_id').eq('telegram_chat_id', String(message.chat.id)).maybeSingle();
    if (clientError) throw clientError;
    if (!client) {
      console.warn(`[Telegram] Ignored inbound message from unlinked chat ${message.chat.id}.`);
      return res.status(200).json({ ok: true, ignored: true });
    }
    if (!text) return res.status(200).json({ ok: true, ignored: true, reason: 'text_messages_only' });
    const body = redactPortalInviteLinks(text);
    const telegramDate = Number(message.date);
    const createdAt = Number.isFinite(telegramDate) && telegramDate > 0
      ? new Date(telegramDate * 1000).toISOString()
      : new Date().toISOString();
    const { data: savedMessage, error } = await supabase.from('telegram_messages').insert({
      client_id: client.id,
      provider_message_id: `telegram:update:${String(update.update_id || message.message_id)}`,
      direction: 'inbound',
      chat_id: String(message.chat.id),
      sender_user_id: message.from?.id ? String(message.from.id) : null,
      body,
      message_type: 'text',
      delivery_status: 'received',
      created_at: createdAt
    }).select('id').single();
    if (error?.code === '23505') {
      const { error: duplicateError } = await supabase.from('telegram_messages')
        .select('id')
        .eq('provider_message_id', `telegram:update:${String(update.update_id || message.message_id)}`)
        .eq('direction', 'inbound')
        .single();
      if (duplicateError) throw duplicateError;
      return res.status(200).json({ ok: true, duplicate: true });
    }
    if (error) throw error;
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('[Telegram] webhook processing failed; returning a retryable response:', error.message);
    return res.status(503).json({ ok: false, message: 'Telegram update could not be stored; please retry.' });
  }
});

module.exports = router;
module.exports.configureWebhook = configureWebhook;
module.exports.notifyClientPortalEmailChanged = notifyClientPortalEmailChanged;
module.exports.sendScheduledTelegramReminder = sendScheduledTelegramReminder;
module.exports.sendClientPortalAccessMessage = sendClientPortalAccessMessage;
module.exports._test = {
  secretMatches,
  expectedWebhookUrl,
  webhookAutoConfigureEnabled,
  isMissingDatabaseSchema,
  getMissingDatabaseTable,
  getMissingDatabaseColumn,
  getRecentWebhookError,
  configureWebhook,
  publicTelegramMessage,
  getTelegramMediaMessageType,
  createTelegramPortalAccessMessage,
  portalInvitationMessageId
};
