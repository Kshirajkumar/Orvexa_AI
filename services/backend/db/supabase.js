/**
 * TaxFlow.AI — Supabase Cloud Database Client
 *
 * PURPOSE: Supabase stores structured metadata and private document objects:
 *   - Client records (name, PAN, GSTIN, phone, entity type)
 *   - Document metadata and private Storage objects
 *   - AI usage counters (queries per client, per month)
 *   - WhatsApp message logs
 *   - Compliance tasks & deadlines
 *   - Extraction results (structured JSON fields)
 *
 * Document binaries are stored in the configured private Storage bucket.
 */

const { createClient } = require('@supabase/supabase-js');
const logger = require('../lib/logger');
const { createPostgrestCircuitBreakerFetch } = require('../lib/postgrestCircuitBreaker');
const { createAuthCircuitBreakerFetch } = require('../lib/authCircuitBreaker');

const SUPABASE_URL = String(process.env.SUPABASE_URL || '').trim();

function isUsableSupabaseKey(value) {
  if (value.startsWith('sb_secret_')) return true;
  if (!value.startsWith('eyJ') || value.split('.').length !== 3 || value.length <= 100) return false;
  try {
    const payload = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8'));
    return payload.role === 'service_role' || payload.role === 'supabase_admin';
  } catch {
    return false;
  }
}

// SUPABASE_SECRET_KEY is the canonical name. Keep the legacy service-role
// variable as a compatibility fallback for existing Render services, but only
// accept it when it passes the same server-key validation below. Never fall
// back to the publishable/anon key for backend work.
const configuredSecretKey = String(process.env.SUPABASE_SECRET_KEY || '').trim();
const configuredLegacyServiceRoleKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const SUPABASE_SERVER_KEY = isUsableSupabaseKey(configuredSecretKey)
  ? configuredSecretKey
  : configuredLegacyServiceRoleKey;

if (!SUPABASE_URL || !isUsableSupabaseKey(SUPABASE_SERVER_KEY) || SUPABASE_URL.includes('YOUR_PROJECT_ID')) {
  const reason = !SUPABASE_URL
    ? 'SUPABASE_URL is missing'
    : SUPABASE_URL.includes('YOUR_PROJECT_ID')
      ? 'SUPABASE_URL is still a placeholder'
    : 'SUPABASE_SECRET_KEY (or the legacy SUPABASE_SERVICE_ROLE_KEY) is missing or not a valid server key';
  logger.warn('SUPABASE', 'cloud database disabled; running in demo mode', {
    reason,
    fix: 'Set SUPABASE_URL and the server-only SUPABASE_SECRET_KEY in services/backend/.env'
  });
}

let supabase = null;
let isConnected = false;
const authCircuit = createAuthCircuitBreakerFetch();
const postgrestCircuit = createPostgrestCircuitBreakerFetch({
  fetchImpl: authCircuit.fetch,
});

try {
  if (SUPABASE_URL && isUsableSupabaseKey(SUPABASE_SERVER_KEY) && !SUPABASE_URL.includes('YOUR_PROJECT_ID')) {
    supabase = createClient(SUPABASE_URL, SUPABASE_SERVER_KEY, {
      global: { fetch: postgrestCircuit.fetch },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      }
    });
    isConnected = true;
    logger.info('SUPABASE', 'cloud database client initialized', { project: SUPABASE_URL });
  }
} catch (err) {
  logger.error('SUPABASE', 'client initialization failed', { error: err });
}

function isUsableAuthKey(value) {
  const trimmed = String(value || '').trim();
  return trimmed.length > 20 && !trimmed.startsWith('your_') && !trimmed.includes('placeholder');
}

/**
 * Create a disposable, non-persisted Supabase Auth client for user-credential
 * operations (login, token refresh, password verification).
 *
 * Never call signInWithPassword / refreshSession on the shared `supabase`
 * singleton: supabase-js stores the resulting user JWT in memory and overrides
 * the service_role Authorization header on all subsequent `.from()` / `.rpc()`
 * calls, causing 42501 permission denied errors across the backend.
 */
function createEphemeralAuthClient({ preferPublishable = false } = {}) {
  if (!SUPABASE_URL || SUPABASE_URL.includes('YOUR_PROJECT_ID')) return null;
  const publishableKey = String(process.env.SUPABASE_PUBLISHABLE_KEY || '').trim();
  const key = preferPublishable && isUsableAuthKey(publishableKey)
    ? publishableKey
    : isUsableSupabaseKey(SUPABASE_SERVER_KEY)
      ? SUPABASE_SERVER_KEY
      : (isUsableAuthKey(publishableKey) ? publishableKey : '');

  if (!key) return null;
  return createClient(SUPABASE_URL, key, {
    global: { fetch: authCircuit.fetch },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

module.exports = {
  supabase,
  isConnected,
  SUPABASE_SERVER_KEY,
  createEphemeralAuthClient,
  getPostgrestCircuitState: () => postgrestCircuit.getState(),
  isPostgrestCircuitOpen: () => {
    const state = postgrestCircuit.getState();
    return Boolean(state?.openUntil && state.openUntil > Date.now());
  },
  getAuthCircuitState: () => authCircuit.getState(),
  isAuthCircuitOpen: () => authCircuit.isOpen(),
  getAuthRetryAfterSeconds: () => authCircuit.getRetryAfterSeconds(),
};
