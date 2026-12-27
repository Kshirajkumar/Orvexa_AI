const FRIENDLY_BACKEND_CONNECTING_MESSAGE =
  'Connecting to the backend service… Establishing a secure connection can take a few moments. This is not an issue with your account or the app—please try again in a few seconds.';

function getSupabaseConfigurationMessage(error, resource) {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || '').toLowerCase();
  if (code === '42501' || /permission denied|not enough privileges|insufficient privilege/.test(message)) {
    console.error(`[Supabase Config] The backend cannot access ${resource}. Verify Render uses the server-only SUPABASE_SECRET_KEY (not the publishable/anon key), confirm the required service_role grants are installed, then restart the backend.`);
    return FRIENDLY_BACKEND_CONNECTING_MESSAGE;
  }
  if (code === 'PGRST205' || code === '42P01' || /could not find the table|relation .* does not exist/.test(message)) {
    console.error(`[Supabase Config] The Supabase migration for ${resource} is not installed. Apply the required database migration, then restart the backend.`);
    return FRIENDLY_BACKEND_CONNECTING_MESSAGE;
  }
  if (/owning ca profile is missing|client portal access cannot be verified|auth account email is missing/.test(message)) {
    console.error(`[Supabase Config] The CA/client identity migration is incomplete for ${resource}. Run client_identity_profiles.sql and repair the affected account before retrying.`);
    return FRIENDLY_BACKEND_CONNECTING_MESSAGE;
  }
  return null;
}

/**
 * Classify Supabase/PostgREST errors for durable extraction review session routes
 * into a structured HTTP status, machine-readable code, retryable flag, and safe message.
 */
function classifyReviewSessionError(error, fallbackMessage) {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || '').toLowerCase();

  if (code === '42501' || /permission denied|not enough privileges|insufficient privilege/.test(message)) {
    return {
      status: 503,
      code: 'REVIEW_SESSION_PERMISSION_ERROR',
      retryable: false,
      message: 'Durable review sessions are temporarily unavailable due to a server permission configuration issue. Your cloud documents remain unchanged.',
    };
  }

  if (
    code === 'PGRST205'
    || code === 'PGRST204'
    || code === 'PGRST202'
    || code === '42P01'
    || code === '42883'
    || code === '42703'
    || /could not find the (table|function|column)|relation .* does not exist|function .* does not exist/.test(message)
  ) {
    return {
      status: 503,
      code: 'REVIEW_SESSION_SCHEMA_UNAVAILABLE',
      retryable: false,
      message: 'Durable review sessions require a pending database update on the server. Your cloud documents remain unchanged.',
    };
  }

  if (code === 'P0002') {
    return {
      status: 404,
      code: 'REVIEW_SESSION_NOT_FOUND',
      retryable: false,
      message: error?.message || 'Active review session not found.',
    };
  }

  if (code === '22023') {
    return {
      status: 409,
      code: 'REVIEW_SESSION_INVALID_STATE',
      retryable: false,
      message: error?.message || 'The review session state is invalid.',
    };
  }

  if (code === '23505') {
    return {
      status: 409,
      code: 'ACTIVE_REVIEW_SESSION',
      retryable: false,
      message: 'Finish or cancel the active review session before starting another client queue.',
    };
  }

  return {
    status: Number.isInteger(error?.status) ? error.status : 503,
    code: 'REVIEW_SESSION_TEMP_UNAVAILABLE',
    retryable: true,
    message: fallbackMessage,
  };
}

module.exports = {
  getSupabaseConfigurationMessage,
  FRIENDLY_BACKEND_CONNECTING_MESSAGE,
  classifyReviewSessionError,
};
