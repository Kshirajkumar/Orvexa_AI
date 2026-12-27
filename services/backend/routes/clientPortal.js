const crypto = require('node:crypto');
const express = require('express');
const path = require('node:path');
const router = express.Router();
const { supabase, isConnected } = require('../db/supabase');
const { requireAuth } = require('../middleware/requireAuth');
const { requireClientPortalAuth } = require('../middleware/requireClientPortalAuth');
const { ACCOUNT_ROLE, isClientAccount } = require('../lib/accountRoles');
const { getSupabaseConfigurationMessage } = require('../lib/supabaseErrors');
const telegramRouter = require('./telegram');
const { consume, RateLimiterUnavailableError } = require('../lib/rateLimiter');
const {
  getActiveClientPortalInvite,
  getOrCreateClientPortalInvite,
  deriveTelegramPortalInviteToken,
  getClientPortalInvitationLink,
  getClientPortalBaseUrl,
  decryptPortalInviteToken,
  hashInviteToken,
  revokeClientPortalInvites,
} = require('../lib/clientPortalInvites');
const {
  getStorageBucket,
  getStorageObjectKey,
  normalizeMimeType,
  sha256
} = require('../lib/documentStorage');
const { validatePurposeHeaders } = require('../lib/filingWorkflow');
const { getLinkedPortalClientId } = require('../lib/portalAccountLink');
const { matchesFileSignature } = require('../lib/fileValidation');
const {
  getPortalAccessVersion,
  getCachedPortalAccess,
  storeCachedPortalAccess,
  invalidateClientPortalAccessCache,
} = require('../lib/clientPortalAccessCache');

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const PORTAL_INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{40,64}$/;
const FILE_TYPES = new Map([
  ['.pdf', { fileType: 'PDF', mimeTypes: ['application/pdf'], signature: buffer => matchesFileSignature('PDF', buffer) }],
  ['.png', { fileType: 'PNG', mimeTypes: ['image/png'], signature: buffer => matchesFileSignature('PNG', buffer) }],
  ['.jpg', { fileType: 'JPG', mimeTypes: ['image/jpeg'], signature: buffer => matchesFileSignature('JPG', buffer) }],
  ['.jpeg', { fileType: 'JPEG', mimeTypes: ['image/jpeg'], signature: buffer => matchesFileSignature('JPEG', buffer) }],
  ['.webp', { fileType: 'WEBP', mimeTypes: ['image/webp'], signature: buffer => matchesFileSignature('WEBP', buffer) }],
  ['.csv', { fileType: 'CSV', mimeTypes: ['text/csv', 'text/plain', 'application/vnd.ms-excel'], signature: buffer => matchesFileSignature('CSV', buffer) }],
  ['.xlsx', {
    fileType: 'XLSX',
    mimeTypes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    signature: buffer => matchesFileSignature('XLSX', buffer)
  }]
]);

function normalizePortalFileName(value) {
  const original = String(value || '').replace(/\\/g, '/');
  const baseName = path.posix.basename(original).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!baseName || baseName === '.' || baseName === '..' || baseName.length > 180) {
    throw new Error('Choose a file with a name under 180 characters.');
  }
  return baseName;
}

function normalizePortalEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isValidPortalEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254;
}

function isAuthEmailAlreadyRegisteredError(error) {
  const code = String(error?.code || '').toLowerCase();
  const message = String(error?.message || '').toLowerCase();
  return code === 'email_exists'
    || code === 'user_already_exists'
    || /already registered|already exists|email.*already.*use|user.*already.*use/.test(message);
}

function getPortalAuthFailure(error) {
  const code = String(error?.code || '').toLowerCase();
  const message = String(error?.message || '');
  if (code === 'email_address_invalid' || /email address.*invalid|invalid.*email/i.test(message)) {
    return {
      status: 400,
      code: 'invalid_email',
      message: 'This email address was rejected. Check it for typing errors and confirm it matches the email your CA has on file.',
    };
  }
  if (code === 'weak_password' || /password.*(weak|short|at least|characters)/i.test(message)) {
    return {
      status: 400,
      code: 'password_policy',
      message: 'Choose a stronger password that meets the portal password requirements, then try again.',
    };
  }
  if (error?.status === 429) {
    return {
      status: 429,
      code: 'portal_auth_rate_limited',
      message: 'Too many account attempts were made. Please wait a few minutes before trying again.',
    };
  }
  if (error?.status === 401 || error?.status === 403 || /invalid api key|invalid jwt|unauthori[sz]ed|forbidden/i.test(message)) {
    return {
      status: 503,
      code: 'portal_auth_configuration',
      message: 'Client portal enrollment is not configured correctly on the practice server. Please contact your practice administrator.',
    };
  }
  if (/database error creating new user|user_profiles|ca_user_profiles|client_user_profiles|ca_client_relationships|on_auth_user_created|trigger/i.test(message)) {
    return {
      status: 503,
      code: 'portal_auth_schema',
      message: 'Client portal enrollment needs a database update on the practice server. Please contact your practice administrator.',
    };
  }
  return {
    status: 503,
    code: 'portal_auth_unavailable',
    message: 'The portal account service is temporarily unavailable. Please try again shortly. If the problem continues, contact your CA.',
  };
}

function getPortalClaimFailure(error) {
  const message = String(error?.message || '');
  if (/owning ca profile is missing|client portal access cannot be verified|identity migration|client portal access references a missing client/i.test(message)) {
    return {
      status: 503,
      code: 'portal_identity_schema',
      message: 'Client portal identity verification is temporarily unavailable because the practice database needs an identity migration or account repair. Please contact your CA.',
    };
  }
  if (/invalid portal invitation|invalid or expired|no longer valid|already linked|not authorized/i.test(message)) {
    return {
      status: 409,
      code: 'portal_invitation_invalid',
      message: 'This invitation is invalid, expired, already used, or does not match this account.',
    };
  }
  return {
    status: 503,
    code: 'portal_claim_database_error',
    message: 'The portal account was created, but the invitation could not be linked. Please try again shortly. If the problem continues, contact your CA.',
  };
}

async function consumeInvitationRateLimit(req, res, purpose) {
  try {
    const token = typeof req.body?.token === 'string' ? req.body.token : 'missing';
    const tokenKey = crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);
    const perToken = await consume(`client-portal:${purpose}:token:${tokenKey}`, 10, 60 * 60);
    if (!perToken.allowed) {
      res.set('Retry-After', String(perToken.retryAfterSeconds));
      res.status(429).json({ success: false, message: 'Too many attempts for this invitation. Please wait and try again.' });
      return false;
    }
    const perIp = await consume(`client-portal:${purpose}:ip:${req.ip || 'unknown'}`, 300, 60 * 60);
    if (!perIp.allowed) {
      res.set('Retry-After', String(perIp.retryAfterSeconds));
      res.status(429).json({ success: false, message: 'Too many attempts. Please wait a while and try again.' });
      return false;
    }
    return true;
  } catch (error) {
    if (error instanceof RateLimiterUnavailableError) {
      res.status(error.status).json({ success: false, message: 'Portal sign-in protection is temporarily unavailable. Please try again shortly.' });
      return false;
    }
    throw error;
  }
}

async function inspectPortalInvite(token, email) {
  if (typeof token !== 'string' || !PORTAL_INVITE_TOKEN_PATTERN.test(token) || !isValidPortalEmail(email)) {
    return { status: 'invalid' };
  }
  const { data: invite, error: inviteError } = await supabase.from('client_portal_invites')
    .select('id, client_id, invited_email, expires_at, consumed_at, revoked_at')
    .eq('token_hash', hashInviteToken(token))
    .maybeSingle();
  if (inviteError) throw inviteError;
  if (
    !invite
    || normalizePortalEmail(invite.invited_email) !== email
  ) return { status: 'invalid' };

  const { data: client, error: clientError } = await supabase.from('clients')
    .select('id, name, entity_type, pan, gstin, phone, email, status, assigned_ca, filing_status, filing_types, vault_folder, total_docs, total_ai_calls, created_at, updated_at')
    .eq('id', invite.client_id)
    .is('deletion_requested_at', null)
    .maybeSingle();
  if (clientError) throw clientError;
  if (
    !client
    || client.status !== 'Active'
    || normalizePortalEmail(client.email) !== email
  ) return { status: 'invalid' };

  if (invite.consumed_at) return { status: 'already_claimed' };
  if (invite.revoked_at || new Date(invite.expires_at).getTime() <= Date.now()) {
    return { status: 'invalid' };
  }
  return { status: 'valid', invite, client };
}

function sendAlreadyClaimedInvitation(res) {
  return res.status(409).json({
    success: false,
    code: 'invitation_already_claimed',
    message: 'Your portal account has already been created. Sign in with the email address and password you chose to upload documents.',
  });
}

router.post('/invitations/status', async (req, res) => {
  try {
    if (!isConnected || !supabase) {
      return res.status(503).json({ success: false, message: 'Client portal enrollment is temporarily unavailable.' });
    }
    if (!(await consumeInvitationRateLimit(req, res, 'status'))) return;
    const token = req.body?.token;
    let alreadyClaimed = false;
    let clientEmailChanged = false;
    if (typeof token === 'string' && PORTAL_INVITE_TOKEN_PATTERN.test(token)) {
      const { data: invite, error } = await supabase.from('client_portal_invites')
        .select('client_id, invited_email, consumed_at')
        .eq('token_hash', hashInviteToken(token))
        .maybeSingle();
      if (error) throw error;
      if (invite) {
        const { data: client, error: clientError } = await supabase.from('clients')
          .select('email, status')
          .eq('id', invite.client_id)
          .maybeSingle();
        if (clientError) throw clientError;
        const emailStillMatches = Boolean(
          client?.status === 'Active'
          && normalizePortalEmail(client.email) === normalizePortalEmail(invite.invited_email)
        );
        alreadyClaimed = Boolean(invite.consumed_at && emailStillMatches);
        clientEmailChanged = Boolean(client?.status === 'Active' && !emailStillMatches);
      }
    }
    return res.json({ success: true, data: { alreadyClaimed, clientEmailChanged } });
  } catch (error) {
    if (error instanceof RateLimiterUnavailableError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('[Client Portal] Invitation status check failed:', error.message);
    return res.status(503).json({ success: false, message: 'The invitation status could not be checked. Please try again shortly.' });
  }
});

async function claimPortalInvite(user, token) {
  if (
    !user?.id
    || !isClientAccount(user)
    || typeof token !== 'string'
    || !PORTAL_INVITE_TOKEN_PATTERN.test(token)
  ) {
    return { error: 'This invitation cannot be used with this account.' };
  }
  const { data, error } = await supabase.rpc('claim_client_portal_invite', {
    p_user_id: user.id,
    p_token_hash: hashInviteToken(token),
  });
  if (error) {
    console.error('[Client Portal] Invitation claim failed:', error.message);
    const failure = getPortalClaimFailure(error);
    return { error: failure.message, code: failure.code, status: failure.status };
  }
  const claimed = Array.isArray(data) ? data[0] : data;
  if (!claimed?.client_id || normalizePortalEmail(claimed.invited_email) !== normalizePortalEmail(user.email)) {
    return { error: 'This invitation could not be connected to the client account.' };
  }
  // Client just created/claimed their portal account on the website — invalidate cached status immediately.
  invalidateClientPortalAccessCache(claimed.client_id);
  return { data: claimed };
}

async function getAuthenticatedPortalUser(req) {
  const authorization = req.headers.authorization || '';
  if (!authorization.startsWith('Bearer ')) return null;
  const token = authorization.slice('Bearer '.length).trim();
  if (!token) return null;
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return null;
  return data.user;
}

function validateFile(buffer, fileName, declaredMimeType) {
  const extension = path.extname(fileName).toLowerCase();
  const definition = FILE_TYPES.get(extension);
  if (!definition) {
    throw Object.assign(new Error('Upload a PDF, PNG, JPG, WEBP, CSV, or XLSX file.'), { status: 415 });
  }

  const mimeType = normalizeMimeType(declaredMimeType);
  if (mimeType !== 'application/octet-stream' && !definition.mimeTypes.includes(mimeType)) {
    throw Object.assign(new Error('The file type does not match its filename.'), { status: 415 });
  }
  if (!definition.signature(buffer)) {
    throw Object.assign(new Error('The uploaded file content does not match a supported file format.'), { status: 415 });
  }
  return { fileType: definition.fileType, mimeType: mimeType === 'application/octet-stream' ? definition.mimeTypes[0] : mimeType };
}

async function requireStaffClient(req, res) {
  if (!isConnected || !supabase) {
    res.status(503).json({ success: false, message: 'Client portal administration is temporarily unavailable.' });
    return null;
  }
  const { data, error } = await supabase
    .from('clients')
    .select('id, name, email, status, telegram_chat_id')
    .eq('id', req.params.clientId)
    .eq('user_id', req.user.id)
    .is('deletion_requested_at', null)
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    res.status(404).json({ success: false, message: 'Client not found.' });
    return null;
  }
  return data;
}

function etagMatchesHeader(ifNoneMatchHeader, version) {
  if (!ifNoneMatchHeader || !version) return false;
  const normalizedTarget = `"${version}"`;
  return String(ifNoneMatchHeader)
    .split(',')
    .map(token => token.trim().replace(/^W\//i, ''))
    .some(token => token === normalizedTarget || token === version || token === '*');
}

router.get('/clients/:clientId/access', requireAuth, async (req, res) => {
  try {
    const client = await requireStaffClient(req, res);
    if (!client) return;
    const forceFresh = req.query?.fresh === '1' || req.query?.fresh === 'true';
    const ifNoneMatch = req.headers['if-none-match'];
    const cached = !forceFresh ? getCachedPortalAccess(client.id) : null;
    if (cached && cached.data.telegramLinked === Boolean(client.telegram_chat_id) && cached.data.email === (client.email || null)) {
      res.set('ETag', `"${cached.version}"`);
      res.set('Cache-Control', 'private, no-cache');
      if (etagMatchesHeader(ifNoneMatch, cached.version)) {
        return res.status(304).end();
      }
      return res.json({ success: true, data: cached.data });
    }
    const readVersion = getPortalAccessVersion(client.id);
    const { data, error } = await supabase
      .from('client_portal_access')
      .select('active, access_status, user_id, invited_email, created_at, updated_at')
      .eq('client_id', client.id)
      .maybeSingle();
    if (error) throw error;
    let invitation = null;
    let invitationStatus = 'not_started';
    let accessWarning = null;
    if (client.email) {
      try {
        getClientPortalBaseUrl();
      } catch (urlError) {
        accessWarning = /CLIENT_PORTAL_URL/i.test(String(urlError.message || ''))
          ? 'Client portal URL is not configured on the backend. Set CLIENT_PORTAL_URL and retry.'
          : 'Client portal URL is not valid on the backend. Check CLIENT_PORTAL_URL and retry.';
      }
    }
    if (!data?.user_id && client.email && data?.access_status !== 'revoked') {
      try {
        // Status reads must stay read-only. Invitation creation/rotation belongs
        // to the explicit invite action below so opening a card stays fast.
        const pendingInvite = await getActiveClientPortalInvite(client.id, client.email);
        if (pendingInvite?.token_ciphertext) {
          try {
            const token = decryptPortalInviteToken(pendingInvite.token_ciphertext);
            if (hashInviteToken(token) === pendingInvite.token_hash) {
              invitation = { status: 'pending', link: getClientPortalInvitationLink(token), expiresAt: pendingInvite.expires_at };
              invitationStatus = 'invitation_pending';
            }
          } catch (inviteError) {
            console.error('[Client Portal] Could not restore pending invitation link:', inviteError.message);
          }
        }
        if (pendingInvite) invitationStatus = 'invitation_pending';
      } catch (inviteError) {
        console.error('[Client Portal] Could not prepare portal invitation while loading access:', inviteError.message);
        accessWarning = accessWarning || getSupabaseConfigurationMessage(inviteError, 'client portal invitations')
          || (/CLIENT_PORTAL_URL|Portal invitation/i.test(String(inviteError.message || ''))
            ? 'Client portal links are not configured on the backend. Set CLIENT_PORTAL_URL and retry.'
            : 'Portal invitation link could not be generated right now.');
      }
    }
    let portalLink = invitation?.link || null;
    if (data?.active && data.user_id) {
      try {
        portalLink = getClientPortalBaseUrl();
      } catch (urlError) {
        console.error('[Client Portal] Could not resolve CLIENT_PORTAL_URL:', urlError.message);
        portalLink = null;
        accessWarning = accessWarning || 'Client portal URL is not configured on the backend. Set CLIENT_PORTAL_URL and retry.';
      }
    }
    const payload = {
      enabled: Boolean(
        data?.active
        && String(data.invited_email || '').toLowerCase() === String(client.email || '').trim().toLowerCase()
      ),
      linked: Boolean(data?.active && data.user_id),
      status: data?.active && data.user_id
        ? 'account_created'
        : data?.access_status === 'paused'
          ? 'paused'
          : data?.access_status === 'revoked'
            ? 'revoked'
            : invitation?.status === 'pending' ? 'invitation_pending' : invitationStatus,
      email: client.email || null,
      createdAt: data?.created_at || null,
      updatedAt: data?.updated_at || null,
      invitation,
      portalLink,
      ...(accessWarning ? { warning: accessWarning } : {}),
      telegramLinked: Boolean(client.telegram_chat_id)
    };
    const stored = accessWarning ? null : storeCachedPortalAccess(client.id, payload, readVersion);
    const responseData = stored ? stored.data : { ...payload, version: undefined };
    if (stored) {
      res.set('ETag', `"${stored.version}"`);
      res.set('Cache-Control', 'private, no-cache');
      if (!forceFresh && etagMatchesHeader(ifNoneMatch, stored.version)) {
        return res.status(304).end();
      }
    }
    return res.json({
      success: true,
      data: responseData
    });
  } catch (error) {
    console.error('[Client Portal] Could not load client access:', error.message);
    const configurationMessage = getSupabaseConfigurationMessage(error, 'client portal access');
    return res.status(503).json({
      success: false,
      message: configurationMessage
        ? 'Client portal status could not be loaded because the backend database setup or permissions need attention. Verify the client portal migrations and service_role access, then retry.'
        : 'Could not load this client’s portal access. Please try again shortly.',
    });
  }
});

router.post('/clients/:clientId/send-access-link', requireAuth, async (req, res) => {
  try {
    const client = await requireStaffClient(req, res);
    if (!client) return;
    if (!client.telegram_chat_id) {
      return res.status(422).json({ success: false, message: 'Link delivery requires a linked Telegram chat for this client.' });
    }
    const result = await telegramRouter.sendClientPortalAccessMessage(client, req.user.id, req.body?.requestId);
    invalidateClientPortalAccessCache(client.id);
    return res.json({ success: true, data: result });
  } catch (error) {
    console.error('[Client Portal] Telegram portal-link delivery failed:', error.message);
    const configMessage = getSupabaseConfigurationMessage(error, 'client portal delivery');
    if (configMessage) {
      return res.status(503).json({ success: false, message: configMessage });
    }
    const isConfigOrUpstreamError = /CLIENT_PORTAL_URL|Portal invitation|Telegram bot|Telegram API/i.test(String(error.message || ''));
    return res.status(error.status || (isConfigOrUpstreamError ? 503 : 500)).json({
      success: false,
      message: error.message || 'Could not send the client portal link through Telegram.',
    });
  }
});

router.post('/invitations/validate', async (req, res) => {
  try {
    if (!isConnected || !supabase) {
      return res.status(503).json({ success: false, message: 'Client portal enrollment is temporarily unavailable.' });
    }
    if (!(await consumeInvitationRateLimit(req, res, 'validate'))) return;
    const token = req.body?.token;
    const email = normalizePortalEmail(req.body?.email);
    const invitation = await inspectPortalInvite(token, email);
    if (invitation.status === 'already_claimed') return sendAlreadyClaimedInvitation(res);
    if (invitation.status !== 'valid') {
      return res.status(400).json({ success: false, message: 'This invitation is invalid or expired. Ask your CA to send you a new portal link.' });
    }
    return res.json({ success: true, data: { email } });
  } catch (error) {
    if (error instanceof RateLimiterUnavailableError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('[Client Portal] Invitation validation failed:', error.message);
    return res.status(503).json({ success: false, message: 'The invitation could not be checked. Please try again shortly.' });
  }
});

router.post('/invitations/register', async (req, res) => {
  let createdUserId = null;
  let createdNewUser = false;
  try {
    if (!isConnected || !supabase) {
      return res.status(503).json({ success: false, message: 'Client portal enrollment is temporarily unavailable.' });
    }
    if (!(await consumeInvitationRateLimit(req, res, 'register'))) return;
    const token = req.body?.token;
    const email = normalizePortalEmail(req.body?.email);
    const password = req.body?.password;
    if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
      return res.status(400).json({ success: false, message: 'Choose a password between 12 and 128 characters.' });
    }
    const invitation = await inspectPortalInvite(token, email);
    if (invitation.status === 'already_claimed') return sendAlreadyClaimedInvitation(res);
    if (invitation.status !== 'valid') {
      return res.status(400).json({ success: false, message: 'This invitation is invalid or expired. Ask your CA to send you a new portal link.' });
    }

    let { data: created, error: createError } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: {
        full_name: invitation.client.name || email,
        client_id: invitation.client.id,
        entity_type: invitation.client.entity_type || null,
        pan: invitation.client.pan || null,
        gstin: invitation.client.gstin || null,
        phone: invitation.client.phone || null,
        status: invitation.client.status || null,
        assigned_ca: invitation.client.assigned_ca || null,
        filing_status: invitation.client.filing_status || null,
        filing_types: invitation.client.filing_types || [],
        vault_folder: invitation.client.vault_folder || null,
        total_docs: invitation.client.total_docs || 0,
        total_ai_calls: invitation.client.total_ai_calls || 0,
      },
      app_metadata: { role: ACCOUNT_ROLE.CLIENT, taxflow_client_portal: true },
    });
    if (createError || !created?.user?.id) {
      if (isAuthEmailAlreadyRegisteredError(createError)) {
        const { data: existingUserId, error: lookupError } = await supabase.rpc('find_client_portal_auth_user', {
          p_email: email,
        });
        if (lookupError) {
          console.error('[Client Portal] Could not verify the existing account for an invitation:', lookupError.message);
          return res.status(502).json({ success: false, message: 'The existing account could not be verified. Please try again or contact your CA.' });
        }
        if (!existingUserId) {
          return res.status(409).json({
            success: false,
            code: 'email_in_use_by_non_portal_account',
            message: 'This email already belongs to an existing TaxFlow account, such as a CA or staff login. Client portal access requires a separate email address. Ask your CA to use an email that is not already used for a TaxFlow account.',
          });
        }
        const { data: existingUserData, error: existingUserError } = await supabase.auth.admin.getUserById(existingUserId);
        const existingUser = existingUserData?.user;
        if (existingUserError || !existingUser || !isClientAccount(existingUser)) {
          console.error('[Client Portal] Existing portal account lookup failed:', existingUserError?.message || 'Account metadata did not match.');
          return res.status(502).json({ success: false, message: 'The existing portal account could not be verified. Please contact your CA.' });
        }
        const linkedClientId = await getLinkedPortalClientId(supabase, existingUserId);
        if (linkedClientId) {
          return res.status(409).json({
            success: false,
            code: 'account_exists_sign_in',
            message: 'This email already has a portal account linked to a client. Sign in with the existing password.',
          });
        }
        const recheckedInvite = await inspectPortalInvite(token, email);
        if (recheckedInvite.status === 'already_claimed') return sendAlreadyClaimedInvitation(res);
        if (recheckedInvite.status !== 'valid') {
          return res.status(409).json({ success: false, code: 'portal_invitation_invalid', message: 'This invitation is invalid, expired, or already used.' });
        }
        const { data: updated, error: updateError } = await supabase.auth.admin.updateUserById(existingUserId, {
          password,
          email_confirm: true,
          app_metadata: { ...existingUser.app_metadata, role: ACCOUNT_ROLE.CLIENT, taxflow_client_portal: true },
        });
        if (updateError || !updated?.user?.id) {
          console.error('[Client Portal] Could not update the existing invited account password:', updateError?.message || 'Supabase returned no user.');
          return res.status(502).json({ success: false, message: 'The portal password could not be updated. Please try again or contact your CA.' });
        }
        created = updated;
      } else {
        console.error('[Client Portal] Could not create the invited client account:', {
          status: createError?.status || null,
          code: createError?.code || null,
          name: createError?.name || null,
          message: createError?.message || 'Supabase returned no user.',
        });
        const failure = getPortalAuthFailure(createError);
        return res.status(failure.status).json({ success: false, code: failure.code, message: failure.message });
      }
    } else {
      createdNewUser = true;
      createdUserId = created.user.id;
    }

    createdUserId = created.user.id;
    const claim = await claimPortalInvite(created.user, token);
    if (claim.error) {
      if (createdNewUser) {
        const { error: cleanupError } = await supabase.auth.admin.deleteUser(createdUserId);
        if (cleanupError) console.error('[Client Portal] Failed to clean up an unclaimed account:', cleanupError.message);
      }
      createdUserId = null;
      const latestInvitation = await inspectPortalInvite(token, email);
      if (latestInvitation.status === 'already_claimed') return sendAlreadyClaimedInvitation(res);
      return res.status(claim.status || 409).json({ success: false, code: claim.code, message: claim.error });
    }
    createdUserId = null;
    return res.status(201).json({ success: true, data: { email } });
  } catch (error) {
    if (createdUserId && createdNewUser) {
      const { error: cleanupError } = await supabase.auth.admin.deleteUser(createdUserId);
      if (cleanupError) console.error('[Client Portal] Failed to clean up an incomplete portal account:', cleanupError.message);
    }
    if (error instanceof RateLimiterUnavailableError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('[Client Portal] Client account registration failed:', error.message);
    return res.status(503).json({ success: false, message: 'Your account could not be created right now. Please try again shortly.' });
  }
});

router.post('/invitations/claim', async (req, res) => {
  try {
    if (!isConnected || !supabase) {
      return res.status(503).json({ success: false, message: 'Client portal enrollment is temporarily unavailable.' });
    }
    if (!(await consumeInvitationRateLimit(req, res, 'claim'))) return;
    const user = await getAuthenticatedPortalUser(req);
    if (!user) return res.status(401).json({ success: false, message: 'Sign in with your invited client account first.' });
    const claim = await claimPortalInvite(user, req.body?.token);
    if (claim.error) return res.status(claim.status || 403).json({ success: false, code: claim.code, message: claim.error });
    return res.json({ success: true, data: claim.data });
  } catch (error) {
    if (error instanceof RateLimiterUnavailableError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('[Client Portal] Authenticated invitation claim failed:', error.message);
    return res.status(503).json({ success: false, message: 'Your portal invitation could not be claimed. Please try again shortly.' });
  }
});

router.post('/clients/:clientId/invite', requireAuth, async (req, res) => {
  try {
    const client = await requireStaffClient(req, res);
    if (!client) return;
    const email = String(client.email || '').trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(422).json({ success: false, message: `This client (${client.name}) does not have a valid email address on file. Add an email to their profile (Clients tab) before sending a portal invitation.` });
    }
    if (client.status !== 'Active') {
      return res.status(422).json({ success: false, message: `Only active clients can receive portal invitations. ${client.name} is currently marked as "${client.status}". Update their status to Active first.` });
    }
    if (await hasClaimedClientPortalAccount(client.id, email)) {
      return res.json({
        success: true,
        data: { email, status: 'account_created', link: getClientPortalBaseUrl(), expiresAt: null }
      });
    }
    const invitation = await getOrCreateClientPortalInvite({
      clientId: client.id,
      email,
      createdBy: req.user.id,
      storeEncryptedToken: true,
    });
    invalidateClientPortalAccessCache(client.id);
    return res.status(invitation.reused ? 200 : 201).json({
      success: true,
      data: {
        email,
        status: invitation.reused ? 'existing' : 'created',
        link: getClientPortalInvitationLink(invitation.token),
        expiresAt: invitation.expiresAt,
      },
    });
  } catch (error) {
    console.error('[Client Portal] Portal invitation creation failed:', error.message);
    const configMessage = getSupabaseConfigurationMessage(error, 'client portal invitations');
    if (configMessage) {
      return res.status(503).json({ success: false, message: configMessage });
    }
    if (/CLIENT_PORTAL_URL|Portal invitation/i.test(String(error.message || ''))) {
      return res.status(503).json({
        success: false,
        message: 'Secure client portal invitations are not configured. Set CLIENT_PORTAL_URL and SUPABASE_SECRET_KEY on the backend, then retry.',
      });
    }
    const friendlyMsg = error.message && error.message.length < 200 ? error.message : 'Could not create the portal invitation. Check the client profile (email, Active status) and try again.';
    return res.status(500).json({ success: false, message: friendlyMsg });
  }
});

async function hasClaimedClientPortalAccount(clientId, email) {
  const { data, error } = await supabase.from('client_portal_access')
    .select('active, user_id, invited_email')
    .eq('client_id', clientId)
    .maybeSingle();
  if (error) throw error;
  if (!data?.active || !data.user_id) return false;
  const { data: authData, error: authError } = await supabase.auth.admin.getUserById(data.user_id);
  if (authError) throw authError;
  return Boolean(
    isClientAccount(authData?.user)
    && String(data.invited_email || '').trim().toLowerCase() === email
    && String(authData.user.email || '').trim().toLowerCase() === email
  );
}

router.patch('/clients/:clientId/access', requireAuth, async (req, res) => {
  try {
    const client = await requireStaffClient(req, res);
    if (!client) return;
    const action = String(req.body?.action || '').trim().toLowerCase();
    if (!['pause', 'resume'].includes(action)) {
      return res.status(400).json({ success: false, message: 'Access action must be pause or resume.' });
    }
    const { data, error } = await supabase
      .from('client_portal_access')
      .update({
        active: action === 'resume',
        access_status: action === 'resume' ? 'active' : 'paused',
        updated_at: new Date().toISOString(),
      })
      .eq('client_id', client.id)
      .neq('access_status', 'revoked')
      .select('id, active, access_status')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: 'This client does not have an enrolled portal account to update.' });
    invalidateClientPortalAccessCache(client.id);
    return res.json({ success: true, data: { active: data.active, status: data.access_status } });
  } catch (error) {
    console.error('[Client Portal] Access pause/resume failed:', error.message);
    return res.status(500).json({ success: false, message: 'Could not update this client’s portal access. Please try again.' });
  }
});

router.delete('/clients/:clientId/access', requireAuth, async (req, res) => {
  try {
    const client = await requireStaffClient(req, res);
    if (!client) return;
    const { data: existing, error: existingError } = await supabase
      .from('client_portal_access')
      .select('id, user_id, access_status')
      .eq('client_id', client.id)
      .maybeSingle();
    if (existingError) throw existingError;
    if (!existing || !existing.user_id) {
      return res.status(404).json({ success: false, message: 'This client does not have an enrolled portal account to revoke.' });
    }

    await revokeClientPortalInvites(client.id);
    const { data, error } = await supabase
      .from('client_portal_access')
      .update({ active: false, access_status: 'revoked', invitation_pending: false, updated_at: new Date().toISOString() })
      .eq('client_id', client.id)
      .eq('user_id', existing.user_id)
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(409).json({ success: false, message: 'Portal access changed before it could be revoked. Refresh and try again.' });
    invalidateClientPortalAccessCache(client.id);

    const { error: deleteError } = await supabase.auth.admin.deleteUser(existing.user_id);
    if (deleteError) {
      console.error('[Client Portal] Revoked access but could not delete client Auth user:', deleteError.message);
      return res.status(503).json({
        success: false,
        code: 'portal_user_cleanup_pending',
        message: 'Portal access was revoked immediately, but the old client account could not be fully removed yet. Retry revoke cleanup before creating a new account link.'
      });
    }
    return res.json({ success: true, data: { enabled: false, status: 'revoked', accountDeleted: true } });
  } catch (error) {
    console.error('[Client Portal] Access revocation failed:', error.message);
    return res.status(500).json({ success: false, message: 'Could not revoke this client’s portal access.' });
  }
});

router.get('/me', requireClientPortalAuth, async (req, res) => {
  return res.json({
    success: true,
    data: {
      client: { id: req.portalClient.id, name: req.portalClient.name },
      email: req.portalUser.email
    }
  });
});

router.get('/documents', requireClientPortalAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('documents_metadata')
      .select('id, file_name, file_type, file_size_kb, category, upload_purpose_code, upload_purpose_text, assessment_year, status, created_at')
      .eq('client_id', req.portalClient.id)
      .eq('source', 'Portal')
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    return res.json({ success: true, data: data || [] });
  } catch (error) {
    console.error('[Client Portal] Document list failed:', error.message);
    return res.status(500).json({ success: false, message: 'Could not load your uploaded documents.' });
  }
});

router.post(
  '/documents',
  requireClientPortalAuth,
  express.raw({ type: 'application/octet-stream', limit: MAX_UPLOAD_BYTES }),
  async (req, res) => {
    let objectKey = null;
    let bucket = null;
    let documentId = null;
    let reservationId = null;
    try {
      const minute = await consume(`client-portal:upload:${req.portalUser.id}:minute`, 5, 60);
      if (!minute.allowed) {
        res.set('Retry-After', String(minute.retryAfterSeconds));
        return res.status(429).json({ success: false, message: 'You have uploaded files too quickly. Please wait a moment and try again.' });
      }
      const day = await consume(`client-portal:upload:${req.portalUser.id}:day`, 50, 86400);
      if (!day.allowed) {
        res.set('Retry-After', String(day.retryAfterSeconds));
        return res.status(429).json({ success: false, message: 'The daily upload limit has been reached. Please contact the practice if you need help.' });
      }

      if (!Buffer.isBuffer(req.body) || !req.body.length) {
        return res.status(400).json({ success: false, message: 'Choose a non-empty file to upload.' });
      }
      if (req.body.length > MAX_UPLOAD_BYTES) {
        return res.status(413).json({ success: false, message: 'Files must be 20 MB or smaller.' });
      }

      let fileName;
      try {
        fileName = normalizePortalFileName(decodeURIComponent(req.get('X-File-Name') || ''));
      } catch {
        return res.status(400).json({ success: false, message: 'The uploaded file name is invalid. Rename the file and try again.' });
      }
      const { fileType, mimeType } = validateFile(req.body, fileName, req.get('X-File-Mime-Type'));
      let uploadPurpose;
      try {
        uploadPurpose = validatePurposeHeaders(
          req.get('X-Upload-Purpose'),
          req.get('X-Upload-Purpose-Text'),
          req.get('X-Assessment-Year')
        );
      } catch (purposeError) {
        return res.status(400).json({ success: false, message: purposeError.message });
      }
      bucket = getStorageBucket();
      if (!bucket) {
        return res.status(503).json({ success: false, message: 'Secure file storage is not configured. Please contact the practice.' });
      }
      const { data: bucketConfig, error: bucketError } = await supabase.storage.getBucket(bucket);
      if (bucketError) {
        console.error('[Client Portal] Private storage bucket check failed:', bucketError.message);
        return res.status(503).json({ success: false, message: 'Secure file storage is temporarily unavailable. Please contact the practice.' });
      }
      if (!bucketConfig || bucketConfig.public !== false) {
        console.error(`[Client Portal] Refusing uploads because bucket "${bucket}" is not private.`);
        return res.status(503).json({ success: false, message: 'Secure file storage is not configured as private. Please contact the practice.' });
      }

      const createdAt = new Date();
      const year = String(createdAt.getUTCFullYear());
      const month = new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' }).format(createdAt);
      documentId = crypto.randomUUID();
      objectKey = getStorageObjectKey({
        userId: req.portalClient.user_id,
        clientId: req.portalClient.id,
        year,
        month,
        category: uploadPurpose.purpose.extractionCategory,
        documentId,
        fileName
      });

      const { data: reservation, error: reservationError } = await supabase.rpc('begin_document_upload', {
        p_user_id: req.portalClient.user_id,
        p_client_id: req.portalClient.id,
        p_document_id: documentId,
        p_created_by: req.portalUser.id
      });
      if (reservationError) throw reservationError;
      reservationId = reservation;

      const uploadBuffer = req.body;
      const { error: uploadError } = await supabase.storage.from(bucket).upload(objectKey, uploadBuffer, {
        contentType: mimeType,
        upsert: false
      });
      if (uploadError) throw uploadError;

      const metadata = {
        id: documentId,
        client_id: req.portalClient.id,
        client_name: req.portalClient.name,
        file_name: fileName,
        file_type: fileType,
        file_size_kb: Number((uploadBuffer.length / 1024).toFixed(2)),
        category: uploadPurpose.purpose.extractionCategory,
        upload_purpose_code: uploadPurpose.purpose.code,
        upload_purpose_text: uploadPurpose.purpose.customText,
        assessment_year: uploadPurpose.assessmentYear,
        classification_status: 'labelled',
        source: 'Portal',
        status: 'Pending',
        storage_bucket: bucket,
        storage_object_path: objectKey,
        file_sha256: sha256(uploadBuffer),
        mime_type: mimeType,
        created_at: createdAt.toISOString()
      };
      const { data, error } = await supabase.rpc('create_document_metadata_if_client_active', {
        p_user_id: req.portalClient.user_id,
        p_reservation_id: reservationId,
        p_document: metadata
      });
      if (error || !data) throw error || new Error('Document metadata was not saved.');
      reservationId = null;

      return res.status(201).json({
        success: true,
        data: Array.isArray(data) ? data[0] : data
      });
    } catch (error) {
      if (error instanceof RateLimiterUnavailableError) {
        return res.status(error.status).json({ success: false, message: error.message });
      }
      if (bucket && objectKey) {
        const { data: savedDocument, error: lookupError } = await supabase
          .from('documents_metadata')
          .select('id')
          .eq('id', documentId)
          .eq('source', 'Portal')
          .maybeSingle();
        if (lookupError) {
          console.error('[Client Portal] Could not confirm failed-upload metadata cleanup:', lookupError.message);
        } else if (!savedDocument) {
          const { error: cleanupError } = await supabase.storage.from(bucket).remove([objectKey]);
          if (cleanupError) console.error('[Client Portal] Failed upload cleanup:', cleanupError.message);
        }
      }
      if (reservationId) {
        try {
          const { error: releaseError } = await supabase.rpc('release_document_upload', {
            p_user_id: req.portalClient.user_id,
            p_reservation_id: reservationId
          });
          if (releaseError) throw releaseError;
        } catch (releaseError) {
          console.error('[Client Portal] Failed to release upload reservation:', releaseError.message);
        }
      }
      if (error.status) return res.status(error.status).json({ success: false, message: error.message });
      console.error('[Client Portal] Upload failed:', error.message);
      return res.status(500).json({ success: false, message: 'The file could not be saved securely. Please try again.' });
    }
  }
);

module.exports = router;
