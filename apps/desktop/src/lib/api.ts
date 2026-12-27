// TaxFlow.AI — API Client Service (Production Grade)
// All API calls require Authorization header when user is authenticated.
import {
  generateOpenRouterNoticeResponse,
  extractDocumentWithOpenRouter,
  getSelectedOpenRouterModel,
  type OpenRouterFallbackCallback,
  sendOpenRouterChat,
} from './openRouter';
import { getOpenRouterApiKey, hasOpenRouterApiKey, isDesktopApp } from './secureCredentials';

// ─── AI Provider Resolution ──────────────────────────────────────────────────
// A saved device key is the provider choice for all AI requests.
export async function resolveAiProvider(): Promise<'local' | 'backend'> {
  if (!isDesktopApp()) return 'backend';
  try {
    return await hasOpenRouterApiKey() ? 'local' : 'backend';
  } catch {
    throw new Error('Could not check secure OpenRouter key storage. No AI request was sent.');
  }
}

// The desktop app always uses the deployed backend. Keep this fixed so local
// Vite/Tauri environment variables cannot silently redirect production app
// traffic to a different or unavailable backend.
const API_ORIGIN = 'https://api.getorvexa.in';
const API_BASE_URL = `${API_ORIGIN}/api/v1`;
const API_TIMEOUT_MS = 10_000;
const API_MUTATION_TIMEOUT_MS = 30_000;
const API_PRIMARY_RETRY_DELAYS_MS = [1_000, 2_500];
const API_READ_CACHE_LIMIT = 300;
const API_READ_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const API_READ_CACHE_MAX_BODY_BYTES = 512 * 1024;

interface ApiReadCacheEntry {
  body: string;
  headers: Array<[string, string]>;
  status: number;
  statusText: string;
  expiresAt: number;
  byteSize: number;
}

// In-memory only: cached API responses may contain client, tax, or message data.
// Authorization is part of the key, and mutations clear the cache after success.
const apiReadCache = new Map<string, ApiReadCacheEntry>();
let apiReadCacheGeneration = 0;
let apiReadCacheBytes = 0;

function apiReadCacheTtl(url: URL): number {
  const path = url.pathname.replace(/\/+$/, '');
  if (/\/metadata\/(countries|filing-types)$/.test(path) || /\/schedules\/timezones$/.test(path)) return 60 * 60_000;
  if (/\/templates(?:\/[^/]+)?$/.test(path) && !path.endsWith('/templates')) return 5 * 60_000;
  if (/\/templates$/.test(path)) return 5 * 60_000;
  if (/\/extraction\/aliases$/.test(path)) return 5 * 60_000;
  if (/\/extraction\/jobs\/[^/]+$/.test(path)) return 2_000;
  if (/\/notifications(?:\?.*)?$/.test(path) || /\/(?:whatsapp\/messages|telegram\/(?:previews|unread))$/.test(path)) return 5_000;
  if (/\/telegram\/clients\/[^/]+\/messages$/.test(path)) return 5_000;
  if (/\/documents(?:\/search)?$/.test(path) || /\/documents\/[^/]+(?:\/versions)?$/.test(path)) return 15_000;
  if (/\/clients(?:\/[^/]+(?:\/documents\/tree)?)?$/.test(path)) return 15_000;
  if (/\/deadlines(?:\/summary|\/upcoming)?$/.test(path) || /\/schedules(?:\/[^/]+)?$/.test(path)) return 15_000;
  return 0;
}

function apiReadCacheKey(request: Request): string {
  return [
    request.url,
    request.headers.get('Authorization') || '',
    request.headers.get('Accept') || '',
    request.headers.get('If-None-Match') || '',
  ].join('::');
}

function restoreCachedApiResponse(entry: ApiReadCacheEntry): Response {
  return new Response(entry.body, {
    status: entry.status,
    statusText: entry.statusText,
    headers: entry.headers,
  });
}

export function clearApiReadCache(): void {
  apiReadCacheGeneration += 1;
  apiReadCache.clear();
  apiReadCacheBytes = 0;
}

function storeApiReadResponse(key: string, response: Response, body: string, ttlMs: number): void {
  const byteSize = new TextEncoder().encode(body).byteLength;
  if (byteSize > API_READ_CACHE_MAX_BODY_BYTES) return;
  const cacheControl = response.headers.get('Cache-Control') || '';
  if (/\bno-store\b/i.test(cacheControl) || response.headers.get('Vary') === '*') return;
  const headers = [...response.headers.entries()].filter(([name]) => !['content-length', 'content-encoding', 'transfer-encoding'].includes(name.toLowerCase()));
  const previous = apiReadCache.get(key);
  if (previous) {
    apiReadCacheBytes -= previous.byteSize;
    apiReadCache.delete(key);
  }
  while (apiReadCache.size >= API_READ_CACHE_LIMIT || apiReadCacheBytes + byteSize > API_READ_CACHE_MAX_BYTES) {
    const oldestKey = apiReadCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = apiReadCache.get(oldestKey);
    if (oldest) apiReadCacheBytes -= oldest.byteSize;
    apiReadCache.delete(oldestKey);
  }
  apiReadCache.set(key, {
    body,
    headers,
    status: response.status,
    statusText: response.statusText,
    expiresAt: Date.now() + ttlMs,
    byteSize,
  });
  apiReadCacheBytes += byteSize;
}

function shouldRetryApiRequest(method: string, status?: number) {
  const replaySafe = ['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
  return replaySafe && (status === undefined || status === 503 || status === 504);
}

const inFlightGetRequests = new Map<string, Promise<Response>>();

async function executeApiRequestWithRetries(request: Request, replaySafe: boolean, hasCallerSignal: boolean): Promise<Response> {
  const primaryAttempts = replaySafe ? API_PRIMARY_RETRY_DELAYS_MS.length + 1 : 1;

  for (let attempt = 0; attempt < primaryAttempts; attempt += 1) {
    try {
      const response = await fetchApiWithTimeout(request, replaySafe ? API_TIMEOUT_MS : (hasCallerSignal ? 0 : API_MUTATION_TIMEOUT_MS));
      if (!replaySafe || !shouldRetryApiRequest(request.method, response.status) || attempt === primaryAttempts - 1) return response;
    } catch (error) {
      if (!replaySafe || request.signal.aborted || attempt === primaryAttempts - 1) throw error;
    }

    if (attempt < primaryAttempts - 1) {
      const baseDelayMs = API_PRIMARY_RETRY_DELAYS_MS[attempt];
      const jitteredDelayMs = Math.min(2_500, Math.round(baseDelayMs * (0.8 + Math.random() * 0.4)));
      await delayApiRetry(jitteredDelayMs, request.signal);
    }
  }

  throw new Error('API request retry attempts exhausted unexpectedly.');
}

async function fetchApiRequest(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin !== API_ORIGIN) return globalThis.fetch(request);
  request.headers.set('X-Client-Application', isDesktopApp() ? 'orvexa-desktop' : 'orvexa-web');

  const method = request.method.toUpperCase();
  const replaySafe = ['GET', 'HEAD', 'OPTIONS'].includes(method);
  const readTtlMs = method === 'GET' ? apiReadCacheTtl(url) : 0;
  const forceRead = request.cache === 'reload' || request.cache === 'no-store' || request.headers.get('Cache-Control')?.includes('no-cache');

  if (method === 'GET' && readTtlMs > 0 && !init?.signal && !forceRead) {
    const cacheKey = apiReadCacheKey(request);
    const cached = apiReadCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      apiReadCache.delete(cacheKey);
      apiReadCache.set(cacheKey, cached);
      return restoreCachedApiResponse(cached);
    }
    if (cached) {
      apiReadCacheBytes -= cached.byteSize;
      apiReadCache.delete(cacheKey);
    }
    const existing = inFlightGetRequests.get(cacheKey);
    if (existing) return (await existing).clone();
    const generation = apiReadCacheGeneration;
    const flight = (async () => {
      const response = await executeApiRequestWithRetries(request, replaySafe, false);
      if (generation === apiReadCacheGeneration && response.ok && response.status === 200 && response.headers.get('content-type')?.includes('application/json')) {
        const body = await response.clone().text();
        storeApiReadResponse(cacheKey, response, body, readTtlMs);
      }
      return response;
    })().finally(() => {
      if (inFlightGetRequests.get(cacheKey) === flight) inFlightGetRequests.delete(cacheKey);
    });
    inFlightGetRequests.set(cacheKey, flight);
    return (await flight).clone();
  }

  // Deduplicate concurrent identical GET requests without custom abort signals.
  if (method === 'GET' && !init?.signal && !forceRead) {
    const authHeader = request.headers.get('Authorization') || '';
    const ifNoneMatch = request.headers.get('If-None-Match') || '';
    const dedupeKey = `${request.url}::${authHeader}::${ifNoneMatch}`;
    const existing = inFlightGetRequests.get(dedupeKey);
    if (existing) {
      try {
        return (await existing).clone();
      } catch {
        // Fall through to a fresh request if the shared flight failed or could not be cloned.
      }
    }
    const flight = executeApiRequestWithRetries(request, replaySafe, false).finally(() => {
      if (inFlightGetRequests.get(dedupeKey) === flight) {
        inFlightGetRequests.delete(dedupeKey);
      }
    });
    inFlightGetRequests.set(dedupeKey, flight);
    return (await flight).clone();
  }

  const generation = apiReadCacheGeneration;
  const response = await executeApiRequestWithRetries(request, replaySafe, Boolean(init?.signal));
  if (!replaySafe && response.ok) clearApiReadCache();
  if (method === 'GET' && readTtlMs > 0 && generation === apiReadCacheGeneration && response.ok && response.status === 200 && response.headers.get('content-type')?.includes('application/json')) {
    const body = await response.clone().text();
    storeApiReadResponse(apiReadCacheKey(request), response, body, readTtlMs);
  }
  return response;
}

async function fetchApiWithTimeout(seed: Request, timeoutMs: number): Promise<Response> {
  if (!timeoutMs) return globalThis.fetch(seed);

  const controller = new AbortController();
  const abortForCaller = () => controller.abort(seed.signal.reason);
  if (seed.signal.aborted) {
    controller.abort(seed.signal.reason);
  } else {
    seed.signal.addEventListener('abort', abortForCaller, { once: true });
  }
  let timedOut = false;
  const timeout = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await globalThis.fetch(new Request(seed.clone(), { signal: controller.signal }));
  } catch (error) {
    if (timedOut && !seed.signal.aborted) throw new ApiRequestTimeoutError();
    throw error;
  } finally {
    window.clearTimeout(timeout);
    seed.signal.removeEventListener('abort', abortForCaller);
  }
}

class ApiRequestTimeoutError extends Error {
  constructor() {
    super('The API request timed out.');
    this.name = 'ApiRequestTimeoutError';
  }
}

export class ExtractionRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ExtractionRequestError';
  }
}

function delayApiRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);

  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

// Every fetch in this module targets the backend API.
const fetch = fetchApiRequest;

// ─── Types ─────────────────────────────────────────────────────

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  practiceType: string;
  membershipNo?: string | null;
  role: string;
  onboardingComplete: boolean;
}

export interface AuthResponse {
  success: boolean;
  message?: string;
  token?: string;
  refreshToken?: string;
  user?: AuthUser;
  needsEmailConfirmation?: boolean;
  accountCreated?: boolean;
  verificationId?: string;
  expiresIn?: number;
  email?: string;
  rateLimited?: boolean;
  retryable?: boolean;
  secondsLeft?: number;
  remainingAttempts?: number;
  accountNotFound?: boolean;
}

// ─── Token helpers ─────────────────────────────────────────────
function getToken(): string | null {
  try {
    const raw = localStorage.getItem('taxflow_session');
    if (!raw) return null;
    return JSON.parse(raw).token || null;
  } catch { return null; }
}

function authHeaders(): Record<string, string> {
  const token = getToken();
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) h['Authorization'] = `Bearer ${token}`;
  return h;
}

let refreshRequest: Promise<AuthResponse | null> | null = null;

function saveSessionTokens(response: AuthResponse): void {
  if (!response.token) return;
  try {
    const raw = localStorage.getItem('taxflow_session');
    const current = raw ? JSON.parse(raw) : {};
    localStorage.setItem('taxflow_session', JSON.stringify({
      ...current,
      ...(response.user ? { user: response.user } : {}),
      token: response.token,
      refreshToken: response.refreshToken || current.refreshToken,
    }));
  } catch {
    // Continue with the in-memory response if storage is unavailable.
  }
}

export async function refreshSession(): Promise<AuthResponse | null> {
  if (!refreshRequest) {
    let refreshToken: string | null = null;
    try {
      const raw = localStorage.getItem('taxflow_session');
      refreshToken = raw ? JSON.parse(raw).refreshToken || null : null;
    } catch {
      refreshToken = null;
    }

    if (!refreshToken) return null;

    refreshRequest = fetch(`${API_BASE_URL}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    })
      .then(async (response) => {
        const data = await response.json() as AuthResponse;
        if (response.ok && data.success && data.token) {
          saveSessionTokens(data);
          return data;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        refreshRequest = null;
      });
  }
  return refreshRequest;
}

async function fetchTelegramJson(url: string, init: RequestInit, timeoutMs: number, operation: string): Promise<{ response: Response; json: any }> {
  const doFetch = async (headers: HeadersInit): Promise<{ response: Response; json: any }> => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetch(url, { ...init, headers, signal: controller.signal });
      } catch {
        if (controller.signal.aborted) {
          const timeoutMessage = /Telegram (message|attachment) delivery/.test(operation)
            ? 'Delivery status is unknown. Check the conversation before retrying.'
            : 'Check the backend connection and try again.';
          throw new Error(`${operation} timed out after ${Math.round(timeoutMs / 1000)} seconds. ${timeoutMessage}`);
        }
        throw new Error(`${operation} could not reach the backend. Check your connection and try again.`);
      }

      let json: any;
      try {
        json = await response.json();
      } catch {
        throw new Error(`${operation} returned an invalid response (HTTP ${response.status}).`);
      }
      return { response, json };
    } finally {
      window.clearTimeout(timeout);
    }
  };

  const initialHeaders = { ...authHeaders(), ...(init.headers as Record<string, string> || {}) };
  let result = await doFetch(initialHeaders);

  // If 401 Unauthorized or expired session message, try silent session refresh and retry once
  const isAuthError = result.response.status === 401 ||
    (!result.json.success && typeof result.json.message === 'string' && /session is invalid or has expired/i.test(result.json.message));

  if (isAuthError) {
    const refreshed = await refreshSession();
    if (refreshed?.token) {
      const requestHeaders = init.headers as Record<string, string> || {};
      const retriedHeaders = { ...requestHeaders, ...authHeaders() };
      if (requestHeaders['Content-Type']) retriedHeaders['Content-Type'] = requestHeaders['Content-Type'];
      result = await doFetch(retriedHeaders);
    } else {
      window.dispatchEvent(new CustomEvent('taxflow:session-expired'));
    }
  }

  return result;
}

export interface NotificationItem {
  id: string;
  event_type: string;
  title: string;
  message: string;
  entity_type?: string | null;
  entity_id?: string | null;
  metadata?: Record<string, unknown>;
  read_at?: string | null;
  created_at: string;
}

async function authRequest<T extends { success: boolean; message?: string }>(
  url: string,
  options: RequestInit,
  retryAfterSessionRefresh = false,
): Promise<T> {
  let res: Response;

  try {
    res = await fetch(url, options);
  } catch {
    throw new Error(
      'The Orvexa backend could not be reached. Check your connection and try again.',
    );
  }

  if (retryAfterSessionRefresh && res.status === 401) {
    const refreshed = await refreshSession();
    if (refreshed?.token) {
      try {
        res = await fetch(url, {
          ...options,
          headers: { ...(options.headers as Record<string, string> || {}), ...authHeaders() },
        });
      } catch {
        throw new Error('The Orvexa backend could not be reached. Check your connection and try again.');
      }
    } else {
      window.dispatchEvent(new CustomEvent('taxflow:session-expired'));
    }
  }

  let data: T;
  try {
    data = await res.json() as T;
  } catch {
    throw new Error(`The backend returned an invalid response (HTTP ${res.status}).`);
  }

  if (!res.ok && !data.message) {
    throw new Error(`The backend request failed (HTTP ${res.status}).`);
  }

  return data;
}

export interface Client {
  id: string;
  name: string;
  entityType: string;
  pan: string;
  gstin: string;
  phone: string;
  email: string;
  status: string;
  assignedCA?: string;
  filingStatus?: string;
  filingTypes?: string[];
  countryId?: string;
  countryName?: string;
  currencyCode?: string;
}

export interface SupportedCountry {
  id: string;
  country_code: string;
  country_name: string;
  tax_authority_name?: string;
  portal_name?: string;
  portal_url?: string;
  currency_code: string;
}

export interface FilingType {
  id: string;
  country_id: string;
  code: string;
  name: string;
  description?: string;
  filing_category?: string;
  filing_frequency?: string;
  output_format: string;
  accepted_file_types: string[];
  government_portal_name?: string;
  government_portal_url?: string;
  specification_version?: string;
  specification_url?: string;
  format_definition?: Record<string, unknown>;
  validation_rules?: Record<string, unknown>;
}

async function metadataRequest<T>(url: string, signal?: AbortSignal): Promise<T> {
  const headers = authHeaders();

  let response: Response;
  try {
    response = await fetch(url, { headers, signal });
  } catch {
    throw new Error('The backend is unavailable. Please check that Orvexa is running and try again.');
  }

  let payload: { success?: boolean; message?: string; data?: T };
  try {
    payload = await response.json();
  } catch {
    throw new Error(`The backend returned an invalid response (HTTP ${response.status}).`);
  }

  if (!response.ok || !payload.success) {
    throw new Error(payload.message || `Could not load reference data (HTTP ${response.status}).`);
  }
  return payload.data || ([] as unknown as T);
}

export function fetchSupportedCountries(): Promise<SupportedCountry[]> {
  return metadataRequest<SupportedCountry[]>(`${API_BASE_URL}/metadata/countries`);
}

export function fetchFilingTypes(countryId: string, signal?: AbortSignal): Promise<FilingType[]> {
  return metadataRequest<FilingType[]>(
    `${API_BASE_URL}/metadata/filing-types?countryId=${encodeURIComponent(countryId)}`,
    signal
  );
}

export interface DocumentItem {
  id: string;
  clientId: string;
  clientName: string;
  fileName: string;
  fileType: string;
  fileSize?: string;
  category: string;
  source: string;
  status: string;
  created_at?: string;
  uploadDate: string;
  confidenceScore: number;
  extractedData?: any;
}

export interface WhatsAppMessage {
  id: string;
  clientId?: string;
  senderPhone: string;
  senderName: string;
  direction: 'inbound' | 'outbound';
  messageType: 'text' | 'document' | 'image';
  body: string;
  timestamp: string;
  status: string;
}

export interface TelegramMessage {
  id: string;
  client_id: string;
  provider_message_id: string;
  direction: 'inbound' | 'outbound';
  chat_id: string;
  sender_user_id?: string | null;
  body: string;
  message_type: string;
  delivery_status: string;
  created_at: string;
}

export interface ComplianceTask {
  id: string;
  clientId: string;
  clientName: string;
  formType: string;
  dueDate: string;
  status: string;
  progress: number;
  assignedTo: string;
}

// ─── Auth API ──────────────────────────────────────────────────

export async function apiSignup(data: {
  name: string;
  email: string;
  password: string;
  practiceType?: string;
  membershipNo?: string;
}): Promise<AuthResponse> {
  return authRequest<AuthResponse>(`${API_BASE_URL}/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
}

export async function apiLogin(email: string, password: string): Promise<AuthResponse> {
  return authRequest<AuthResponse>(`${API_BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
}

export async function apiVerifyEmailOtp(verificationId: string, code: string): Promise<{ success: boolean; message?: string; email?: string }> {
  return authRequest<{ success: boolean; message?: string; email?: string }>(`${API_BASE_URL}/auth/verify-email-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ verificationId, code })
  });
}

export async function apiResendEmailOtp(verificationId: string, email: string): Promise<{ success: boolean; message?: string; verificationId?: string; expiresIn?: number }> {
  return authRequest<{ success: boolean; message?: string; verificationId?: string; expiresIn?: number }>(`${API_BASE_URL}/auth/resend-email-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ verificationId, email })
  });
}

export async function apiVerifyAccountDeletionPassword(password: string): Promise<{ success: boolean; message?: string; challenge?: string; expiresIn?: number; token?: string; refreshToken?: string }> {
  const result = await authRequest<{ success: boolean; message?: string; challenge?: string; expiresIn?: number; token?: string; refreshToken?: string }>(`${API_BASE_URL}/auth/delete-account/verify`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ password })
  }, true);
  if (result?.success && result.token) {
    saveSessionTokens({ success: true, token: result.token, refreshToken: result.refreshToken });
  }
  return result;
}

export async function apiConfirmAccountDeletion(challenge: string, confirmation: string): Promise<{ success: boolean; message?: string }> {
  // Deletion challenge already proves authentication — do NOT retry on 401
  // so we never fire taxflow:session-expired during the deletion flow.
  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}/auth/delete-account/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challenge, confirmation })
    });
  } catch {
    throw new Error('The Orvexa backend could not be reached. Check your connection and try again.');
  }
  let data: { success: boolean; message?: string };
  try {
    data = await res.json();
  } catch {
    throw new Error(`The backend returned an invalid response (HTTP ${res.status}).`);
  }
  if (!res.ok && !data.message) {
    throw new Error(`Account deletion request failed (HTTP ${res.status}).`);
  }
  return data;
}

export async function apiForgotPassword(email: string): Promise<{ success: boolean; message: string }> {
  const res = await fetch(`${API_BASE_URL}/auth/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email })
  });
  return res.json();
}

export async function apiGetMe(): Promise<AuthResponse> {
  let res = await fetch(`${API_BASE_URL}/auth/me`, { headers: authHeaders() });
  if (res.status === 401) {
    const refreshed = await refreshSession();
    if (refreshed?.token) {
      res = await fetch(`${API_BASE_URL}/auth/me`, { headers: authHeaders() });
    }
  }
  return res.json();
}

export async function apiGetMeWithToken(token: string): Promise<AuthResponse> {
  const res = await fetch(`${API_BASE_URL}/auth/me`, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });
  return res.json();
}

export async function fetchNotifications(options: { forceRefresh?: boolean } = {}): Promise<{ data: NotificationItem[]; unreadCount: number }> {
  const headers = authHeaders();
  const response = await fetch(`${API_BASE_URL}/notifications?limit=20`, { headers, cache: options.forceRefresh ? 'reload' : 'default' });
  let payload: { success?: boolean; data?: NotificationItem[]; unreadCount?: number; message?: string };
  try { payload = await response.json(); } catch { throw new Error(`The notification service returned an invalid response (HTTP ${response.status}).`); }
  if (!response.ok || !payload.success) throw new Error(payload.message || `Could not load notifications (HTTP ${response.status}).`);
  return { data: payload.data || [], unreadCount: payload.unreadCount || 0 };
}

export async function markNotificationsRead(): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/notifications/read`, { method: 'POST', headers: authHeaders() });
  if (!response.ok) throw new Error(`Could not mark notifications as read (HTTP ${response.status}).`);
}

export async function apiUpdateProfile(data: {
  name?: string;
  practiceType?: string;
  membershipNo?: string;
}): Promise<AuthResponse> {
  return authRequest<AuthResponse>(
    `${API_BASE_URL}/auth/profile`,
    {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify(data),
    },
    true,
  );
}

export async function apiCompleteOnboarding(): Promise<{ success: boolean; message?: string }> {
  return authRequest(
    `${API_BASE_URL}/auth/onboarding-complete`,
    { method: 'POST', headers: authHeaders(), body: '{}' },
    true,
  );
}

export interface ClientPortalAccess {
  enabled: boolean;
  linked: boolean;
  email: string | null;
  createdAt: string | null;
  updatedAt?: string | null;
  version?: string;
  status: 'account_created' | 'invitation_pending' | 'invitation_expired' | 'paused' | 'revoked' | 'pending' | 'not_started';
  invitation?: { status: string; link: string; expiresAt: string } | null;
  portalLink: string | null;
  telegramLinked: boolean;
  warning?: string | null;
}

export type ClientPortalAccessFetchResult =
  | { notModified: true }
  | { notModified: false; data: ClientPortalAccess; etag: string | null };

export async function fetchClientPortalAccessConditional(
  clientId: string,
  options: { etag?: string | null; fresh?: boolean } = {},
): Promise<ClientPortalAccessFetchResult> {
  const query = options.fresh ? '?fresh=1' : '';
  const url = `${API_BASE_URL}/client-portal/clients/${encodeURIComponent(clientId)}/access${query}`;
  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = { ...authHeaders() };
    if (options.etag && !options.fresh) {
      headers['If-None-Match'] = options.etag.startsWith('"') ? options.etag : `"${options.etag}"`;
    }
    return headers;
  };

  let res: Response;
  try {
    res = await fetch(url, { method: 'GET', headers: buildHeaders() });
  } catch {
    throw new Error('The Orvexa backend could not be reached. Check your connection and try again.');
  }

  if (res.status === 401) {
    const refreshed = await refreshSession();
    if (refreshed?.token) {
      try {
        res = await fetch(url, { method: 'GET', headers: buildHeaders() });
      } catch {
        throw new Error('The Orvexa backend could not be reached. Check your connection and try again.');
      }
    } else {
      window.dispatchEvent(new CustomEvent('taxflow:session-expired'));
    }
  }

  if (res.status === 304) {
    return { notModified: true };
  }

  let response: { success: boolean; message?: string; data?: ClientPortalAccess };
  try {
    response = await res.json() as { success: boolean; message?: string; data?: ClientPortalAccess };
  } catch {
    throw new Error(`The backend returned an invalid response (HTTP ${res.status}).`);
  }

  if (!res.ok || !response.success || !response.data) {
    throw new Error(response.message || `Could not load client portal access (HTTP ${res.status}).`);
  }

  const headerEtag = res.headers.get('ETag');
  const normalizedEtag = headerEtag
    ? headerEtag.trim().replace(/^W\//i, '').replace(/^"|"$/g, '')
    : (response.data.version || null);

  return {
    notModified: false,
    data: {
      ...response.data,
      version: response.data.version || normalizedEtag || undefined,
    },
    etag: normalizedEtag,
  };
}

export async function fetchClientPortalAccess(clientId: string): Promise<ClientPortalAccess> {
  const result = await fetchClientPortalAccessConditional(clientId);
  if (result.notModified) {
    throw new Error('Could not load client portal access.');
  }
  return result.data;
}

export async function inviteClientToPortal(clientId: string): Promise<{ email: string; link: string; expiresAt: string | null; status: string }> {
  const response = await authRequest<{
    success: boolean;
    message?: string;
    data?: { email: string; link: string; expiresAt: string | null; status: string };
  }>(
    `${API_BASE_URL}/client-portal/clients/${encodeURIComponent(clientId)}/invite`,
    { method: 'POST', headers: authHeaders(), body: '{}' },
  );
  if (!response.success || !response.data) {
    throw new Error(response.message || 'Could not create the client portal invitation.');
  }
  return response.data;
}

export async function revokeClientPortalAccess(clientId: string): Promise<void> {
  const response = await authRequest<{ success: boolean; message?: string }>(
    `${API_BASE_URL}/client-portal/clients/${encodeURIComponent(clientId)}/access`,
    { method: 'DELETE', headers: authHeaders() },
  );
  if (!response.success) {
    throw new Error(response.message || 'Could not revoke client portal access.');
  }
}

export async function updateClientPortalAccess(clientId: string, action: 'pause' | 'resume'): Promise<{ status: string; active: boolean }> {
  const response = await authRequest<{ success: boolean; message?: string; data?: { status: string; active: boolean } }>(
    `${API_BASE_URL}/client-portal/clients/${encodeURIComponent(clientId)}/access`,
    { method: 'PATCH', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) },
  );
  if (!response.success || !response.data) {
    throw new Error(response.message || `Could not ${action} client portal access.`);
  }
  return response.data;
}

export async function sendClientPortalLinkToTelegram(clientId: string): Promise<{ accountCreated: boolean; link: string }> {
  const response = await authRequest<{
    success: boolean;
    message?: string;
    data?: { accountCreated: boolean; link: string };
  }>(
    `${API_BASE_URL}/client-portal/clients/${encodeURIComponent(clientId)}/send-access-link`,
    { method: 'POST', headers: authHeaders(), body: JSON.stringify({ requestId: crypto.randomUUID() }) },
  );
  if (!response.success || !response.data) {
    throw new Error(response.message || 'Could not send the client portal link through Telegram.');
  }
  return response.data;
}

// ─── Client API ────────────────────────────────────────────────

export async function fetchClients(options: { forceRefresh?: boolean } = {}): Promise<Client[]> {
  const request = () => authRequest<{ success: boolean; message?: string; data?: Client[] }>(
    `${API_BASE_URL}/clients`,
    { headers: authHeaders(), cache: options.forceRefresh ? 'reload' : 'default' },
  );
  let response = await request();
  if (!response.success && /session is invalid or has expired/i.test(response.message || '')) {
    const refreshed = await refreshSession();
    if (refreshed?.token) {
      response = await request();
    } else {
      window.dispatchEvent(new CustomEvent('taxflow:session-expired'));
    }
  }
  if (!response.success || !Array.isArray(response.data)) {
    throw new Error(response.message || 'The backend returned an invalid client list.');
  }
  return response.data;
}

export async function createClient(clientData: Partial<Client>): Promise<Client | null> {
  const payload = {
      name: clientData.name,
      entity_type: clientData.entityType === 'Private Limited' ? 'Pvt Ltd' : (clientData.entityType === 'Other' ? 'Individual' : clientData.entityType),
      pan: clientData.pan || null,
      gstin: clientData.gstin || null,
      phone: clientData.phone || `not-provided-${crypto.randomUUID()}`,
      email: clientData.email || null,
      country_id: clientData.countryId || null,
      assigned_ca: clientData.assignedCA || null,
      filing_types: clientData.filingTypes || [],
  };
  try {
    const res = await fetch(`${API_BASE_URL}/clients`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });
    let json: any;
    try { json = await res.json(); } catch { throw new Error(`The backend returned an invalid response (HTTP ${res.status}).`); }
    if (!res.ok || !json.success) throw new Error(json.message || `Failed to save client (HTTP ${res.status}).`);

    return json.data;
  } catch (err: any) {
    if (err instanceof TypeError) {
      throw new Error('The TaxFlow.AI backend is not reachable. Start the app with “npm run dev:full” and try again.');
    }
    throw err;
  }
}

export async function updateClient(clientId: string, clientData: Partial<Client>): Promise<Client> {
  const res = await fetch(`${API_BASE_URL}/clients/${clientId}`, {
    method: 'PATCH',
    headers: authHeaders(),
    body: JSON.stringify({
      name: clientData.name,
      entity_type: clientData.entityType,
      pan: clientData.pan || null,
      gstin: clientData.gstin || null,
      phone: clientData.phone || null,
      email: clientData.email || null,
      country_id: clientData.countryId || null,
      filing_types: clientData.filingTypes || [],
    }),
  });
  const json = await res.json();
  if (!res.ok || !json.success) throw new Error(json.message || `Failed to update client (HTTP ${res.status}).`);

  return json.data;
}

export async function deleteClient(clientId: string): Promise<{ id: string; name: string; deletionJobId?: string; deletionStatus?: string }> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}/clients/${encodeURIComponent(clientId)}`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
  } catch {
    throw new Error('The Orvexa backend is unavailable. Nothing was deleted.');
  }
  let json: any;
  try { json = await res.json(); } catch { throw new Error(`The backend returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success) throw new Error(json.message || `Could not delete the client (HTTP ${res.status}).`);

  if (!json.data?.id || !json.data?.name) throw new Error('The client deletion endpoint returned an incomplete response.');
  if (json.source === 'supabase' && typeof json.data.deletionJobId !== 'string') {
    throw new Error('The client was marked for deletion, but its cloud cleanup job was not returned.');
  }
  return json.data;
}

export interface DocumentTreeEntry {
  name: string;
  type: 'folder' | 'file';
  documentId?: string;
  category?: string;
  versionCount?: number;
  size?: number;
  modifiedAt: string;
  extraction?: {
    status: string;
    currentVersion: number | null;
    approvedVersion: number | null;
    score: number | null;
  };
  children?: DocumentTreeEntry[];
}

export interface DocumentVersionItem {
  id: string;
  version_number: number;
  file_name: string;
  file_type: string;
  file_size_kb: number | null;
  mime_type: string | null;
  created_at: string;
}

export interface ExtractionVersionItem {
  id: string;
  version_number: number;
  version_kind: 'ai' | 'ai_rerun' | 'edit' | 'restore';
  data: Record<string, unknown>;
  source_data?: Record<string, unknown> | null;
  provider_score: number | null;
  computed_score: number | null;
  schema_version: string;
  created_by: string | null;
  created_at: string;
}

export interface ExtractionHistoryResponse {
  document: {
    id: string;
    client_id: string;
    category: string;
    extraction_status: string | null;
    current_extraction_version: number | null;
    approved_extraction_version: number | null;
  };
  versions: ExtractionVersionItem[];
}

export interface ExtractionComparison {
  path: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface ExtractionComparisonResult {
  changedFieldPaths: string[];
  changes: ExtractionComparison[];
}

export interface StorageCleanupJob {
  id: string;
  target_type: 'client' | 'document';
  status: 'pending' | 'processing' | 'retrying' | 'auth_cleanup_pending' | 'failed' | 'completed';
  attempt_count: number;
  next_attempt_at?: string | null;
  last_error?: string | null;
  error_message?: string | null;
  created_at: string;
  completed_at: string | null;
  message: string;
}

export interface DocumentTreeResponse {
  clientId: string;
  clientName: string;
  entries: DocumentTreeEntry[];
}

export interface CloudDocumentSearchResult {
  documentId: string;
  clientId: string;
  clientName: string;
  fileName: string;
  size: number;
  modifiedAt: string;
}

export interface TelegramSearchResult {
  id: string;
  clientId: string;
  clientName: string;
  body: string;
  createdAt: string;
}

export async function searchCloudDocuments(query: string, signal?: AbortSignal): Promise<CloudDocumentSearchResult[]> {
  const params = new URLSearchParams({ q: query });
  const res = await fetch(`${API_BASE_URL}/documents/search?${params}`, { headers: authHeaders(), signal });
  let json: any;
  try { json = await res.json(); } catch { throw new Error(`Cloud document search returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success) throw new Error(json.message || `Could not search cloud documents (HTTP ${res.status}).`);
  return Array.isArray(json.data) ? json.data : [];
}

export async function searchTelegramMessages(query: string, signal?: AbortSignal): Promise<TelegramSearchResult[]> {
  const params = new URLSearchParams({ q: query });
  const res = await fetch(`${API_BASE_URL}/telegram/search?${params}`, { headers: authHeaders(), signal });
  let json: any;
  try { json = await res.json(); } catch { throw new Error(`Telegram search returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success) throw new Error(json.message || `Could not search Telegram messages (HTTP ${res.status}).`);
  return Array.isArray(json.data) ? json.data : [];
}

export async function fetchCloudDocumentFile(documentId: string, versionId?: string, signal?: AbortSignal): Promise<Blob> {
  let res: Response;
  try {
    const fileRoute = versionId
      ? `/documents/${encodeURIComponent(documentId)}/versions/${encodeURIComponent(versionId)}/file`
      : `/documents/${encodeURIComponent(documentId)}/file`;
    res = await fetch(`${API_BASE_URL}${fileRoute}`, {
      headers: authHeaders(),
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new Error('The backend is unavailable. The cloud document could not be opened.');
  }
  if (!res.ok) {
    let message = `Could not open the cloud document (HTTP ${res.status}).`;
    try {
      const json = await res.json();
      message = json.message || message;
    } catch { /* Keep the status-based error. */ }
    throw new Error(message);
  }
  return res.blob();
}

export async function fetchClientDocumentTree(clientId: string, signal?: AbortSignal): Promise<DocumentTreeResponse> {
  const headers = authHeaders();
  const res = await fetch(`${API_BASE_URL}/clients/${encodeURIComponent(clientId)}/documents/tree`, { headers, signal });
  let json: any;
  try { json = await res.json(); } catch { throw new Error(`Cloud document listing returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success) throw new Error(json.message || `Could not load cloud documents (HTTP ${res.status}).`);
  return json.data;
}

export async function startStoredDocumentExtraction(documentId: string, category?: string) {
  const res = await fetch(`${API_BASE_URL}/extraction/process`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ documentId, category }),
  });
  let json: any;
  try { json = await res.json(); } catch { throw new Error(`Extraction returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success) throw new Error(json.message || `Could not start AI extraction (HTTP ${res.status}).`);
  return json;
}

export async function fetchDocumentVersions(documentId: string): Promise<DocumentVersionItem[]> {
  const res = await fetch(`${API_BASE_URL}/documents/${encodeURIComponent(documentId)}/versions`, { headers: authHeaders() });
  let json: any;
  try { json = await res.json(); } catch { throw new Error(`Document versions returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success || !Array.isArray(json.data)) {
    throw new Error(json.message || `Could not load document versions (HTTP ${res.status}).`);
  }
  return json.data;
}

export async function fetchExtractionVersions(documentId: string): Promise<ExtractionHistoryResponse> {
  const res = await fetch(`${API_BASE_URL}/extraction/versions/${encodeURIComponent(documentId)}`, { headers: authHeaders() });
  let json: any;
  try { json = await res.json(); } catch { throw new Error(`Extraction history returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success || !json.data?.document || !Array.isArray(json.data.versions)) {
    throw new Error(json.message || `Could not load extraction history (HTTP ${res.status}).`);
  }
  return json.data;
}

export async function compareExtractionVersions(documentId: string, from: number, to: number): Promise<{ comparison: ExtractionComparisonResult; from: ExtractionVersionItem; to: ExtractionVersionItem }> {
  const params = new URLSearchParams({ from: String(from), to: String(to) });
  const res = await fetch(`${API_BASE_URL}/extraction/versions/${encodeURIComponent(documentId)}/compare?${params}`, { headers: authHeaders() });
  let json: any;
  try { json = await res.json(); } catch { throw new Error(`Extraction comparison returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success || !json.data?.comparison || !json.data?.from || !json.data?.to) {
    throw new Error(json.message || `Could not compare extraction versions (HTTP ${res.status}).`);
  }
  return json.data;
}

export async function restoreExtractionVersion(documentId: string, versionNumber: number, expectedCurrentVersion: number, note?: string): Promise<ExtractionVersionItem> {
  const res = await fetch(`${API_BASE_URL}/extraction/versions/${encodeURIComponent(documentId)}/restore`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ versionNumber, expectedCurrentVersion, note }),
  });
  let json: any;
  try { json = await res.json(); } catch { throw new Error(`Extraction restore returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success || !json.data) throw new Error(json.message || `Could not restore extraction version (HTTP ${res.status}).`);
  return json.data;
}

export async function replaceCloudDocumentVersion(documentId: string, fileName: string, fileType: string, fileBase64: string): Promise<DocumentVersionItem> {
  const res = await fetch(`${API_BASE_URL}/documents/${encodeURIComponent(documentId)}/versions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ fileName, fileType, fileBase64 }),
  });
  let json: any;
  try { json = await res.json(); } catch { throw new Error(`Replacement upload returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success || !json.data) {
    throw new Error(json.message || `Could not upload a new document version (HTTP ${res.status}).`);
  }
  return json.data;
}

export async function updateCloudDocumentDetails(documentId: string, details: { fileName: string; category: string; assessmentYear?: string }): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/documents/${encodeURIComponent(documentId)}`, {
    method: 'PATCH',
    headers: authHeaders(),
    body: JSON.stringify(details),
  });
  let json: any;
  try { json = await res.json(); } catch { throw new Error(`Document details returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success) throw new Error(json.message || `Could not update document details (HTTP ${res.status}).`);
}

export const BACKEND_CONNECTING_MESSAGE =
  'Connecting to the backend service… Establishing a secure connection can take a few moments. This is not an issue with your account or the app—please try again in a few seconds.';

async function fetchCleanupJson(url: string, init: RequestInit, fallbackError: string): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new Error(BACKEND_CONNECTING_MESSAGE);
  }
  let json: any;
  try {
    json = await res.json();
  } catch {
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      throw new Error(BACKEND_CONNECTING_MESSAGE);
    }
    throw new Error(`${fallbackError} (HTTP ${res.status}).`);
  }
  if (!res.ok || !json.success) {
    throw new Error(json.message || `${fallbackError} (HTTP ${res.status}).`);
  }
  return json;
}

export async function fetchStorageCleanupJob(jobId: string): Promise<StorageCleanupJob> {
  const json = await fetchCleanupJson(
    `${API_BASE_URL}/storage-cleanup/${encodeURIComponent(jobId)}`,
    { headers: authHeaders() },
    'Could not load cleanup status',
  );
  if (!json.data) throw new Error('Could not load cleanup status.');
  return json.data;
}

export async function fetchStorageCleanupJobs(): Promise<StorageCleanupJob[]> {
  const json = await fetchCleanupJson(
    `${API_BASE_URL}/storage-cleanup`,
    { headers: authHeaders() },
    'Could not load cleanup jobs',
  );
  if (!Array.isArray(json.data)) throw new Error('Could not load cleanup jobs.');
  return json.data;
}

export async function retryStorageCleanupJob(jobId: string): Promise<void> {
  await fetchCleanupJson(
    `${API_BASE_URL}/storage-cleanup/${encodeURIComponent(jobId)}/retry`,
    { method: 'POST', headers: authHeaders() },
    'Could not retry cleanup',
  );
}

export async function deleteCloudDocument(documentId: string): Promise<StorageCleanupJob> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}/documents/${encodeURIComponent(documentId)}`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
  } catch {
    throw new Error('The backend is unavailable. The cloud document was not deleted.');
  }

  let json: any;
  try { json = await res.json(); } catch { throw new Error(`The cloud document endpoint returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success || !json.data) throw new Error(json.message || `The file could not be deleted (HTTP ${res.status}).`);
  if (typeof json.data.deletionJobId !== 'string') {
    throw new Error('The document was marked for deletion, but its cloud cleanup job was not returned.');
  }
  return {
    id: json.data.deletionJobId,
    target_type: 'document',
    status: json.data.deletionStatus || 'pending',
    attempt_count: 0,
    created_at: new Date().toISOString(),
    completed_at: null,
    message: json.message || 'Document deletion was queued.',
  };
}

// ─── Documents API ─────────────────────────────────────────────

async function fetchListPages<T>(url: string, init: RequestInit, errorMessage: string): Promise<T[]> {
  const items: T[] = [];
  let offset = 0;
  for (;;) {
    const pageUrl = new URL(url);
    pageUrl.searchParams.set('limit', '200');
    pageUrl.searchParams.set('offset', String(offset));
    const res = await fetch(pageUrl.toString(), init);
    const json = await res.json();
    if (!res.ok || json.success === false) throw new Error(json.message || `${errorMessage} (HTTP ${res.status}).`);
    if (!Array.isArray(json.data)) throw new Error(errorMessage);
    items.push(...json.data);
    const nextOffset = json.pagination?.nextOffset;
    // Older servers and demo responses return the complete list without pagination.
    if (nextOffset == null) return items;
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) throw new Error('Invalid list pagination.');
    offset = nextOffset;
  }
}

export async function fetchDocuments(clientId?: string, options: { forceRefresh?: boolean } = {}): Promise<DocumentItem[]> {
  try {
    const url = clientId ? `${API_BASE_URL}/documents?clientId=${clientId}` : `${API_BASE_URL}/documents`;
    const headers = authHeaders();
    return await fetchListPages<DocumentItem>(url, { headers, cache: options.forceRefresh ? 'reload' : 'default' }, 'Could not load documents');
  } catch (err) {
    if (options.forceRefresh) throw err;
    console.warn('Failed to fetch documents', err);
    return [];
  }
}

export async function fetchClientDocuments(clientId: string, signal?: AbortSignal, options: { forceRefresh?: boolean } = {}): Promise<DocumentItem[]> {
  return fetchListPages<DocumentItem>(`${API_BASE_URL}/documents?clientId=${encodeURIComponent(clientId)}`, {
    headers: authHeaders(), signal, cache: options.forceRefresh ? 'reload' : 'default'
  }, 'Could not load this client’s files');
}

export interface DocumentUploadResponse {
  data?: {
    id: string;
    client_id: string;
    file_name: string;
    file_size_kb?: number;
    created_at?: string;
  };
  message?: string;
  source?: string;
}

export async function uploadDocument(payload: {
  clientId: string;
  fileName: string;
  fileType: string;
  category: string;
  assessmentYear?: string;
  fileBase64?: string;
  source?: string;
  signal?: AbortSignal;
}): Promise<DocumentUploadResponse> {
  const { signal, ...requestBody } = payload;
  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}/documents`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(requestBody),
      signal,
    });
  } catch {
    throw new Error('The TaxFlow.AI backend is unavailable. Start the backend and try again.');
  }

  let json: any;
  try {
    json = await res.json();
  } catch {
    throw new Error(`The backend returned an invalid upload response (HTTP ${res.status}).`);
  }
  if (!res.ok || !json.success) {
    throw new Error(json.message || `The file could not be uploaded (HTTP ${res.status}).`);
  }


  return json;
}

export function getDocumentFileUrl(docId: string): string {
  return `${API_BASE_URL}/documents/${encodeURIComponent(docId)}/file`;
}

export async function fetchDocumentPreview(documentId: string, signal?: AbortSignal): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(getDocumentFileUrl(documentId), { headers: authHeaders(), signal });
  } catch {
    throw new Error('The original file could not be reached. Check the backend connection.');
  }
  if (!res.ok) {
    let message = '';
    try { message = (await res.json()).message || ''; } catch {}
    throw new Error(message || `The original file could not be opened (HTTP ${res.status}).`);
  }
  return res.blob();
}

export async function verifyDocumentExtraction(documentId: string, verifiedBy = 'CA Admin', correctedData?: Record<string, unknown>, note = 'Reviewed in Orvexa') {
  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}/documents/${encodeURIComponent(documentId)}/verify`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ verifiedBy, correctedData, note })
    });
  } catch {
    throw new Error('The reviewed extraction could not be saved because the backend is unavailable.');
  }
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    throw new Error(`Could not save the reviewed extraction (HTTP ${res.status}).`);
  }
  if (!res.ok || !json.success) {
    throw new Error(json.message || `Could not save the reviewed extraction (HTTP ${res.status}).`);
  }
  return json;
}

export interface InvoiceDuplicate {
  id: string;
  invoiceNumber: string | null;
  vendorName: string | null;
  vendorGstin: string | null;
  data: Record<string, unknown>;
}

export interface InvoiceReviewResult {
  success: boolean;
  code?: 'DUPLICATE_EXACT' | 'DUPLICATE_MATCH' | 'REVIEW_IN_PROGRESS' | 'INVOICE_REVIEW_PENDING' | 'PENDING_REVIEW_DATA';
  message: string;
  data?: {
    status?: string;
    invoice?: InvoiceDuplicate;
    invoiceRecordId?: string;
    invoiceVersion?: number;
    reviewedData?: Record<string, unknown>;
  };
}

export class InvoiceReviewError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = 'InvoiceReviewError';
  }
}

export async function approveInvoiceReview(
  documentId: string,
  correctedData: Record<string, unknown>,
  existingInvoiceId?: string,
): Promise<InvoiceReviewResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/extraction/review`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ documentId, correctedData, existingInvoiceId })
    });
  } catch {
    throw new InvoiceReviewError('The save result could not be confirmed. Retry without leaving this review.', true);
  }

  let result: InvoiceReviewResult;
  try {
    result = await response.json() as InvoiceReviewResult;
  } catch {
    throw new InvoiceReviewError(
      `The backend returned an invalid approval response (HTTP ${response.status}). Retry this review.`,
      response.status >= 500,
    );
  }
  if (result.code === 'DUPLICATE_EXACT' || result.code === 'DUPLICATE_MATCH' || result.code === 'PENDING_REVIEW_DATA') return result;
  if (!response.ok || !result.success) {
    throw new InvoiceReviewError(
      result.message || `The invoice could not be saved (HTTP ${response.status}).`,
      response.status >= 500 || response.status === 408 || response.status === 429,
    );
  }
  return result;
}

async function runBackendDocumentExtraction(
  documentId: string,
  category: string,
  signal?: AbortSignal,
  assessmentYear?: string,
  pdfPassword?: string,
  localOpenRouterModel?: string,
  preferLocalOpenRouter = false,
) {
  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}/extraction/process`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        documentId,
        category,
        assessmentYear,
        pdfPassword,
        ...(preferLocalOpenRouter ? {
          preferLocalOpenRouter: true,
          ...(localOpenRouterModel ? { localOpenRouterModel } : {}),
        } : {}),
      }),
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new Error('The extraction service is unavailable. The uploaded file is still safe in private Supabase Storage.');
  }

  let json: any;
  try { json = await res.json(); } catch { throw new Error(`The extraction service returned an invalid response (HTTP ${res.status}).`); }
  if (!res.ok || !json.success) {
    throw new ExtractionRequestError(
      json.message || `AI extraction failed (HTTP ${res.status}).`,
      res.status,
      typeof json.code === 'string' ? json.code : undefined,
      json.data && typeof json.data === 'object' && !Array.isArray(json.data) ? json.data : undefined,
    );
  }

  if (res.status === 202 && json.code === 'EXTRACTION_QUEUED') {
    const jobId = json.data?.jobId;
    if (typeof jobId !== 'string') throw new Error('The extraction queue returned an invalid job identifier.');
    const deadline = Date.now() + 10 * 60 * 1000;
    for (let attempt = 0; attempt < 64 && Date.now() < deadline; attempt += 1) {
      const delay = Math.min(1500 * (2 ** Math.min(attempt, 3)), 10_000, deadline - Date.now());
      await delayApiRetry(Math.max(0, delay), signal || new AbortController().signal);
      if (Date.now() >= deadline) break;
      let statusResponse: Response;
      try {
        statusResponse = await fetch(`${API_BASE_URL}/extraction/jobs/${encodeURIComponent(jobId)}`, {
          headers: authHeaders(),
          signal,
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        if (error instanceof TypeError && !signal?.aborted) continue;
        throw new Error('The extraction job status is unavailable. Refresh the extraction queue to check its progress.');
      }
      if ([429, 502, 503, 504].includes(statusResponse.status)) continue;
      let statusJson: any;
      try { statusJson = await statusResponse.json(); } catch {
        throw new Error(`The extraction service returned an invalid job status (HTTP ${statusResponse.status}).`);
      }
      if (!statusResponse.ok || !statusJson.success) {
        throw new ExtractionRequestError(statusJson.message || 'The extraction job status could not be loaded.', statusResponse.status);
      }
      const job = statusJson.data;
      if (job.status === 'completed') {
        if (!job.result?.extracted_data || typeof job.result.extracted_data !== 'object') {
          throw new Error('Extraction completed, but the saved review fields could not be loaded. Refresh the document before retrying.');
        }
        return { success: true, source: 'supabase', message: 'Document extracted. Review all values before use.', data: job.result };
      }
      if (job.status === 'awaiting_password') {
        throw new ExtractionRequestError(job.dead_letter_reason || 'This PDF is password-protected.', 409, 'AWAITING_PASSWORD');
      }
      if (job.status === 'cancelled') {
        throw new ExtractionRequestError('Extraction was cancelled.', 409, 'EXTRACTION_CANCELLED');
      }
      if (['dead_letter', 'failed'].includes(job.status)) {
        throw new ExtractionRequestError(job.dead_letter_reason || 'The extraction job did not complete.', 422, job.status.toUpperCase());
      }
    }
    throw new ExtractionRequestError('Extraction is still running in the background. Refresh the queue to check its status.', 408, 'EXTRACTION_STILL_RUNNING');
  }

  return json;
}

export async function processDocumentExtraction(
  documentId: string,
  category = 'General',
  signal?: AbortSignal,
  assessmentYear?: string,
  pdfPassword?: string,
) {
  let localModel: string | undefined;
  let localApiKey: string | undefined;
  if (await resolveAiProvider() === 'local') {
    localApiKey = await getOpenRouterApiKey();
    localModel = getSelectedOpenRouterModel() || undefined;
  }

  if (!localApiKey) {
    return runBackendDocumentExtraction(documentId, category, signal, assessmentYear, pdfPassword);
  }

  let challenge: Record<string, unknown>;
  try {
    return await runBackendDocumentExtraction(
      documentId,
      category,
      signal,
      assessmentYear,
      pdfPassword,
      localModel,
      true,
    );
  } catch (error) {
    if (!(error instanceof ExtractionRequestError) || error.code !== 'LOCAL_OPENROUTER_REQUIRED') throw error;
    challenge = error.data || {};
  }

  const systemPrompt = challenge.systemPrompt;
  const userPrompt = challenge.userPrompt;
  const fileName = challenge.fileName;
  const runId = challenge.extractionRunId;
  if (typeof systemPrompt !== 'string'
    || typeof userPrompt !== 'string'
    || typeof fileName !== 'string'
    || typeof runId !== 'string'
    || !localModel) {
    throw new Error('The backend returned an incomplete local extraction request. Retry extraction.');
  }

  try {
    const file = await fetchDocumentPreview(documentId, signal);
    const providerResult = await extractDocumentWithOpenRouter({
      apiKey: localApiKey,
      model: localModel,
      file,
      fileName,
      systemPrompt,
      userPrompt,
      signal,
    });
    const response = await fetch(`${API_BASE_URL}/extraction/local-provider-result`, {
      method: 'POST',
      headers: authHeaders(),
      signal,
      body: JSON.stringify({
        documentId,
        category,
        extractionRunId: runId,
        ...providerResult,
      }),
    });
    let result: any;
    try { result = await response.json(); } catch {
      throw new Error(`The extraction service returned an invalid response (HTTP ${response.status}).`);
    }
    if (!response.ok || !result.success) {
      throw new ExtractionRequestError(
        result.message || `OpenRouter extraction could not be saved (HTTP ${response.status}).`,
        response.status,
        typeof result.code === 'string' ? result.code : undefined,
        result.data && typeof result.data === 'object' && !Array.isArray(result.data) ? result.data : undefined,
      );
    }
    return result;
  } catch (error) {
    try {
      await fetch(`${API_BASE_URL}/extraction/local-provider-runs/${encodeURIComponent(runId)}/fail`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ status: signal?.aborted ? 'cancelled' : 'failed' }),
      });
    } catch (statusError) {
      console.warn('Could not record the failed local OpenRouter extraction attempt.', statusError);
    }
    throw error;
  }
}

export interface ExtractionReviewQueueItem {
  id: string;
  document_id: string | null;
  queue_order: number;
  source_kind: 'upload' | 'cloud';
  file_name: string;
  category: string;
  assessment_year: string | null;
  status: 'waiting_upload' | 'queued' | 'uploading' | 'extracting' | 'awaiting_password' | 'ready_for_review' | 'approved' | 'failed' | 'cancelled';
  error_message: string | null;
  document?: {
    id: string;
    file_name: string;
    category: string;
    extracted_data: Record<string, unknown> | null;
    extraction_status: string | null;
    current_extraction_version: number | null;
  } | null;
  extractionEnvelope?: {
    fields?: Record<string, { page?: number | null; raw_text?: string | null; confidence?: number | null; bbox?: number[] | null; method?: string | null }>;
    warnings?: Array<string | { message?: string }>;
    overall_score?: { review_score?: number | null };
  } | null;
}

export interface ExtractionReviewSession {
  id: string;
  client_id: string;
  status: 'active' | 'completed' | 'cancelled';
  created_at: string;
  updated_at: string;
  items: ExtractionReviewQueueItem[];
}

async function extractionSessionRequest(url: string, method: string, body?: unknown) {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${url}`, {
      method,
      headers: authHeaders(),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ExtractionRequestError(
      'The durable extraction review service is unavailable. Your stored source files are unchanged.',
      0,
      'NETWORK_UNAVAILABLE',
      { retryable: true },
    );
  }
  let result: any;
  try {
    result = await response.json();
  } catch {
    throw new ExtractionRequestError(
      `The extraction review service returned an invalid response (HTTP ${response.status}).`,
      response.status,
      'INVALID_RESPONSE',
      { retryable: response.status >= 500 },
    );
  }
  if (!response.ok || !result.success) {
    throw new ExtractionRequestError(
      result.message || `The extraction review request failed (HTTP ${response.status}).`,
      response.status,
      typeof result.code === 'string' ? result.code : undefined,
      {
        retryable: typeof result.retryable === 'boolean' ? result.retryable : response.status >= 500,
      },
    );
  }
  return result.data;
}

export async function fetchActiveExtractionReviewSession(): Promise<ExtractionReviewSession | null> {
  return extractionSessionRequest('/extraction/review-sessions/active', 'GET');
}

export async function startExtractionReviewSession(clientId: string): Promise<Pick<ExtractionReviewSession, 'id' | 'client_id' | 'status'>> {
  return extractionSessionRequest('/extraction/review-sessions', 'POST', { clientId });
}

export async function appendExtractionReviewSessionItems(
  sessionId: string,
  items: Array<{
    documentId?: string | null;
    sourceKind: 'upload' | 'cloud';
    fileName: string;
    category: string;
    assessmentYear?: string | null;
  }>,
): Promise<ExtractionReviewQueueItem[]> {
  return extractionSessionRequest(`/extraction/review-sessions/${encodeURIComponent(sessionId)}/items`, 'POST', { items });
}

export async function updateExtractionReviewSessionItem(
  sessionId: string,
  itemId: string,
  update: {
    status: ExtractionReviewQueueItem['status'];
    documentId?: string | null;
    errorMessage?: string;
  },
): Promise<ExtractionReviewQueueItem> {
  return extractionSessionRequest(
    `/extraction/review-sessions/${encodeURIComponent(sessionId)}/items/${encodeURIComponent(itemId)}`,
    'PATCH',
    update,
  );
}

export async function cancelExtractionReviewSession(sessionId: string): Promise<void> {
  await extractionSessionRequest(`/extraction/review-sessions/${encodeURIComponent(sessionId)}`, 'DELETE');
}

export async function cancelDocumentExtraction(documentId: string): Promise<{ status: string; cancelled: boolean }> {
  const response = await fetchApiRequest(`${API_BASE_URL}/extraction/cancel`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ documentId }),
  });
  let result: any;
  try {
    result = await response.json();
  } catch {
    throw new Error(`The extraction service returned an invalid cancellation response (HTTP ${response.status}).`);
  }
  if (!response.ok || !result.success || typeof result.data?.cancelled !== 'boolean') {
    throw new Error(result.message || `The extraction could not be cancelled (HTTP ${response.status}).`);
  }
  return result.data;
}

export interface ExtractionFieldAlias {
  id: string | null;
  aliasLabel: string;
  canonicalField: string;
  source: 'system' | 'practice';
}

export async function fetchExtractionFieldAliases(category: string): Promise<{ aliases: ExtractionFieldAlias[]; canonicalFields: string[] }> {
  return extractionSessionRequest(`/extraction/aliases?category=${encodeURIComponent(category)}`, 'GET');
}

export async function saveExtractionFieldAlias(input: {
  category: string;
  aliasLabel: string;
  canonicalField: string;
}): Promise<ExtractionFieldAlias> {
  return extractionSessionRequest('/extraction/aliases', 'POST', input);
}

export async function deleteExtractionFieldAlias(aliasId: string): Promise<void> {
  await extractionSessionRequest(`/extraction/aliases/${encodeURIComponent(aliasId)}`, 'DELETE');
}

// ─── WhatsApp API ──────────────────────────────────────────────

export async function fetchWhatsAppMessages(options: { forceRefresh?: boolean } = {}): Promise<WhatsAppMessage[]> {
  try {
    const res = await fetch(`${API_BASE_URL}/whatsapp/messages`, { headers: authHeaders(), cache: options.forceRefresh ? 'reload' : 'default' });
    const json = await res.json();
    if (!res.ok || json.success === false) throw new Error(json.message || `Could not load WhatsApp messages (HTTP ${res.status}).`);
    if (!Array.isArray(json.data)) return [];
    return json.data.map((message: Record<string, unknown>) => ({
      id: String(message.id || ''),
      clientId: String(message.client_id || message.clientId || ''),
      senderPhone: String(message.sender_phone || message.senderPhone || ''),
      senderName: String(message.sender_name || message.senderName || ''),
      direction: message.direction === 'outbound' ? 'outbound' : 'inbound',
      messageType: message.message_type === 'document' || message.message_type === 'image'
        ? message.message_type
        : message.messageType === 'document' || message.messageType === 'image'
          ? message.messageType
          : 'text',
      body: String(message.body || ''),
      timestamp: String(message.created_at || message.timestamp || ''),
      status: String(message.status || 'received'),
    }));
  } catch (err) {
    if (options.forceRefresh) throw err;
    console.warn('Failed to fetch WhatsApp messages', err);
    return [];
  }
}

export interface WhatsAppStatus {
  connected: boolean;
  configured: boolean;
  message?: string;
  phoneNumberId?: string;
}

export async function fetchWhatsAppStatus(): Promise<WhatsAppStatus> {
  try {
    const res = await fetch(`${API_BASE_URL}/whatsapp/status`, { headers: authHeaders() });
    const json = await res.json();
    return {
      connected: Boolean(json.connected),
      configured: Boolean(json.configured),
      message: json.message,
      phoneNumberId: json.phoneNumberId,
    };
  } catch {
    return { connected: false, configured: false, message: 'WhatsApp backend service is unreachable.' };
  }
}

export async function sendWhatsAppManualMessage(clientId: string, toPhone: string, message: string): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/whatsapp/send`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId, toPhone, message }),
  });
  const json = await res.json();
  if (!res.ok || !json.success) {
    throw new Error(json.message || `Failed to send WhatsApp message (HTTP ${res.status}).`);
  }
}

export interface TelegramStatus {
  connected: boolean;
  bot?: { username?: string; name?: string };
  message?: string;
  diagnostics?: {
    expectedWebhookUrl: string | null;
    webhookUrl: string | null;
    webhookMatchesThisService: boolean | null;
    webhookPendingUpdates: number;
    webhookLastError: string | null;
    webhookLastErrorAt?: string | null;
    telegramSchemaReady: boolean;
    clientPortalInvitesReady: boolean;
    storageBucket: string | null;
    storageBucketReady: boolean;
    webhookAutoConfigureEnabled: boolean;
    webhookIngress?: 'direct' | 'relay' | 'unconfigured';
    warnings: string[];
  };
}

export async function fetchTelegramStatus(): Promise<TelegramStatus> {
  const { response: res, json } = await fetchTelegramJson(`${API_BASE_URL}/telegram/status`, { headers: authHeaders() }, 20000, 'Telegram status check');
  if (!res.ok || !json.success) throw new Error(json.message || `Telegram status failed (HTTP ${res.status}).`);
  return json;
}

export async function createTelegramLink(clientId: string): Promise<{ link: string; expiresAt: string }> {
  const { response: res, json } = await fetchTelegramJson(`${API_BASE_URL}/telegram/clients/${encodeURIComponent(clientId)}/link`, { method: 'POST', headers: authHeaders(), body: '{}' }, 30000, 'Telegram connection');
  if (!res.ok || !json.success) throw new Error(json.message || `Unable to create Telegram link (HTTP ${res.status}).`);
  return json;
}

export async function fetchTelegramMessages(clientId: string): Promise<{ linked: boolean; messages: TelegramMessage[] }> {
  const { response: res, json } = await fetchTelegramJson(`${API_BASE_URL}/telegram/clients/${encodeURIComponent(clientId)}/messages?limit=200`, { headers: authHeaders() }, 30000, 'Telegram conversation');
  if (!res.ok || !json.success) throw new Error(json.message || `Unable to load Telegram conversation (HTTP ${res.status}).`);
  return { linked: Boolean(json.linked), messages: json.data || [] };
}

export async function sendTelegramMessage(clientId: string, message: string, requestId: string = crypto.randomUUID()): Promise<TelegramMessage> {
  const { response: res, json } = await fetchTelegramJson(`${API_BASE_URL}/telegram/send`, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ clientId, message, approved: true, requestId }) }, 60000, 'Telegram message delivery');
  if (!res.ok || !json.success) throw new Error(json.message || `Unable to send Telegram message (HTTP ${res.status}).`);
  if (!json.data || typeof json.data.id !== 'string') {
    throw new Error('Telegram sent the message, but the backend did not return its saved conversation message.');
  }
  return json.data;
}

export async function editTelegramMessage(clientId: string, messageId: string, message: string): Promise<TelegramMessage> {
  const { response: res, json } = await fetchTelegramJson(
    `${API_BASE_URL}/telegram/clients/${encodeURIComponent(clientId)}/messages/${encodeURIComponent(messageId)}`,
    { method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ message }) },
    30000,
    'Telegram message edit',
  );
  if (!res.ok || !json.success) throw new Error(json.message || `Unable to edit Telegram message (HTTP ${res.status}).`);
  if (!json.data || typeof json.data.id !== 'string') {
    throw new Error('Telegram edited the message, but the backend did not return the updated message.');
  }
  return json.data;
}

export async function deleteTelegramMessage(
  clientId: string,
  messageId: string,
  scope: 'unsend' | 'local' = 'unsend',
): Promise<{ id: string; unsentFromTelegram: boolean }> {
  const query = scope === 'local' ? '?scope=local' : '';
  const { response: res, json } = await fetchTelegramJson(
    `${API_BASE_URL}/telegram/clients/${encodeURIComponent(clientId)}/messages/${encodeURIComponent(messageId)}${query}`,
    { method: 'DELETE', headers: authHeaders() },
    30000,
    'Telegram message delete',
  );
  if (!res.ok || !json.success) throw new Error(json.message || `Unable to delete Telegram message (HTTP ${res.status}).`);
  return (json.data as { id: string; unsentFromTelegram: boolean }) || { id: messageId, unsentFromTelegram: false };
}

export interface TelegramUnreadSummary {
  counts: Record<string, number>;
  total: number | null;
  available?: boolean;
  degraded?: boolean;
}

export interface TelegramPreview {
  client_id: string;
  body: string;
  message_type: string;
  direction: 'inbound' | 'outbound';
  created_at: string;
}

export async function fetchTelegramUnread(): Promise<TelegramUnreadSummary> {
  const { response: res, json } = await fetchTelegramJson(`${API_BASE_URL}/telegram/unread`, { headers: authHeaders() }, 10000, 'Telegram unread summary');
  if (!res.ok || !json.success) throw new Error(json.message || `Unable to load Telegram unread counts (HTTP ${res.status}).`);
  return {
    counts: json.counts && typeof json.counts === 'object' ? json.counts : {},
    total: typeof json.total === 'number' ? json.total : null,
    available: json.available !== false,
    degraded: Boolean(json.degraded),
  };
}

export async function fetchTelegramPreviews(): Promise<Record<string, TelegramPreview>> {
  const { response: res, json } = await fetchTelegramJson(`${API_BASE_URL}/telegram/previews`, { headers: authHeaders() }, 10000, 'Telegram message previews');
  if (!res.ok || !json.success) throw new Error(json.message || `Unable to load Telegram message previews (HTTP ${res.status}).`);
  return json.data || {};
}

export async function markTelegramClientRead(clientId: string): Promise<void> {
  const { response: res, json } = await fetchTelegramJson(`${API_BASE_URL}/telegram/clients/${encodeURIComponent(clientId)}/read`, { method: 'POST', headers: authHeaders() }, 10000, 'Mark client read');
  if (!res.ok || !json.success) throw new Error(json.message || `Unable to mark Telegram messages as read (HTTP ${res.status}).`);
}

// ─── Compliance API ────────────────────────────────────────────

export async function fetchComplianceTasks(options: { forceRefresh?: boolean } = {}): Promise<ComplianceTask[]> {
  try {
    return await fetchListPages<ComplianceTask>(`${API_BASE_URL}/deadlines`, {
      headers: authHeaders(), cache: options.forceRefresh ? 'reload' : 'default'
    }, 'Could not load deadlines');
  } catch (err) {
    if (options.forceRefresh) throw err;
    console.warn('Failed to fetch compliance tasks', err);
    return [];
  }
}

// ─── Generate API ──────────────────────────────────────────────

export async function generateNoticeResponse(payload: {
  clientId: string;
  noticeText: string;
  section?: string;
}, onFallback?: OpenRouterFallbackCallback) {
  if (await resolveAiProvider() === 'local') {
    const result = await generateOpenRouterNoticeResponse(payload, onFallback);
    return {
      success: true,
      source: 'openrouter',
      data: { draftText: result.text, model: result.model },
    };
  }

  const res = await fetch(`${API_BASE_URL}/generate/notice-response`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  let json: { success?: boolean; message?: string; [key: string]: unknown };
  try {
    json = await res.json() as typeof json;
  } catch {
    throw new Error(`The notice response service returned an invalid response (HTTP ${res.status}).`);
  }
  if (!res.ok || !json.success) {
    throw new Error(json.message || `Could not generate the notice response (HTTP ${res.status}).`);
  }
  return json;
}

// ─── Health ────────────────────────────────────────────────────

// ─── Message Templates ─────────────────────────────────────────

export interface MessageTemplate {
  id: string;
  template_key?: string | null;
  user_id?: string | null;
  source?: 'default' | 'private';
  country_code?: string | null;
  name: string;
  cat: string;
  body: string;
  protected?: boolean;
}

export async function fetchTemplates(): Promise<MessageTemplate[]> {
  const response = await authRequest<{ success: boolean; message?: string; data?: MessageTemplate[] }>(
    `${API_BASE_URL}/templates`,
    { method: 'GET', headers: authHeaders() },
    true,
  );
  if (!response.success) throw new Error(response.message || 'Could not load templates.');
  return response.data || [];
}

export async function createTemplate(data: { name: string; cat: string; body: string }): Promise<MessageTemplate> {
  const response = await authRequest<{ success: boolean; message?: string; data?: MessageTemplate }>(
    `${API_BASE_URL}/templates`,
    { method: 'POST', headers: authHeaders(), body: JSON.stringify(data) },
  );
  if (!response.success || !response.data) throw new Error(response.message || 'Could not create template.');
  return response.data;
}

export async function updateTemplate(templateId: string, data: { name?: string; cat?: string; body?: string }): Promise<MessageTemplate> {
  const response = await authRequest<{ success: boolean; message?: string; data?: MessageTemplate }>(
    `${API_BASE_URL}/templates/${encodeURIComponent(templateId)}`,
    { method: 'PATCH', headers: authHeaders(), body: JSON.stringify(data) },
  );
  if (!response.success || !response.data) throw new Error(response.message || 'Could not update template.');
  return response.data;
}

export async function deleteTemplate(templateId: string): Promise<void> {
  const response = await authRequest<{ success: boolean; message?: string }>(
    `${API_BASE_URL}/templates/${encodeURIComponent(templateId)}`,
    { method: 'DELETE', headers: authHeaders() },
  );
  if (!response.success) throw new Error(response.message || 'Could not delete template.');
}

export interface SupportedCountryTimezone {
  country_id: string;
  country_code: string;
  country_name: string;
  timezone_name: string;
  is_default: boolean;
}

export interface TelegramMessageSchedule {
  id: string;
  client_id: string;
  template_id: string | null;
  message_body: string;
  repeat_mode: 'once' | 'daily';
  timezone_name: string;
  scheduled_at: string | null;
  local_time: string | null;
  next_run_at: string | null;
  status: 'active' | 'completed' | 'cancelled' | 'failed';
  attempt_count: number;
  occurrence_count: number;
  last_sent_at: string | null;
  last_error: string | null;
  created_at: string;
  client?: { id: string; name: string; country_id: string };
}

const FALLBACK_COUNTRY_TIMEZONES: SupportedCountryTimezone[] = [
  { country_id: '10000000-0000-4000-8000-000000000001', country_code: 'IN', country_name: 'India', timezone_name: 'Asia/Kolkata', is_default: true },
  { country_id: '10000000-0000-4000-8000-000000000002', country_code: 'US', country_name: 'United States', timezone_name: 'America/New_York', is_default: true },
  { country_id: '10000000-0000-4000-8000-000000000002', country_code: 'US', country_name: 'United States', timezone_name: 'America/Chicago', is_default: false },
  { country_id: '10000000-0000-4000-8000-000000000002', country_code: 'US', country_name: 'United States', timezone_name: 'America/Denver', is_default: false },
  { country_id: '10000000-0000-4000-8000-000000000002', country_code: 'US', country_name: 'United States', timezone_name: 'America/Los_Angeles', is_default: false },
  { country_id: '10000000-0000-4000-8000-000000000003', country_code: 'AE', country_name: 'United Arab Emirates', timezone_name: 'Asia/Dubai', is_default: true },
  { country_id: '10000000-0000-4000-8000-000000000004', country_code: 'SG', country_name: 'Singapore', timezone_name: 'Asia/Singapore', is_default: true },
  { country_id: '10000000-0000-4000-8000-000000000005', country_code: 'GB', country_name: 'United Kingdom', timezone_name: 'Europe/London', is_default: true },
];

export async function fetchSupportedCountryTimezones(): Promise<SupportedCountryTimezone[]> {
  const response = await authRequest<{ success: boolean; message?: string; data?: SupportedCountryTimezone[] }>(
    `${API_BASE_URL}/schedules/timezones`,
    { method: 'GET', headers: authHeaders() },
  );
  if (!response.success) throw new Error(response.message || 'Could not load country time zones.');
  return response.data || FALLBACK_COUNTRY_TIMEZONES;
}

export async function fetchTelegramSchedules(): Promise<TelegramMessageSchedule[]> {
  const response = await authRequest<{ success: boolean; message?: string; data?: TelegramMessageSchedule[] }>(
    `${API_BASE_URL}/schedules`,
    { method: 'GET', headers: authHeaders() },
  );
  if (!response.success) throw new Error(response.message || 'Could not load scheduled reminders.');
  return response.data || [];
}

export async function createTelegramSchedule(data: {
  clientId: string;
  templateId?: string;
  messageBody: string;
  repeatMode: 'once' | 'daily';
  timezoneName: string;
  scheduledLocal?: string;
  localTime?: string;
}): Promise<TelegramMessageSchedule> {
  // Built-in templates use stable symbolic keys (for example, "itr"); only
  // persisted private templates have UUIDs accepted by the schedules table.
  const payload = {
    ...data,
    ...(data.templateId && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.templateId)
      ? { templateId: data.templateId }
      : { templateId: undefined }),
  };
  let response = await authRequest<{ success: boolean; message?: string; data?: TelegramMessageSchedule }>(
    `${API_BASE_URL}/schedules`,
    {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    },
  );
  if (!response.success || !response.data) throw new Error(response.message || 'Could not create scheduled reminder.');
  return response.data;
}

export async function cancelTelegramSchedule(scheduleId: string): Promise<void> {
  const response = await authRequest<{ success: boolean; message?: string }>(
    `${API_BASE_URL}/schedules/${encodeURIComponent(scheduleId)}`,
    { method: 'DELETE', headers: authHeaders() },
  );
  if (!response.success) throw new Error(response.message || 'Could not cancel scheduled reminder.');
}

export async function retryTelegramSchedule(scheduleId: string): Promise<void> {
  const response = await authRequest<{ success: boolean; message?: string }>(
    `${API_BASE_URL}/schedules/${encodeURIComponent(scheduleId)}/retry`,
    { method: 'POST', headers: authHeaders() },
  );
  if (!response.success) throw new Error(response.message || 'Could not retry scheduled reminder.');
}

export async function sendChatMessage(
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  onFallback?: OpenRouterFallbackCallback,
) {
  if (await resolveAiProvider() === 'local') {
    const result = await sendOpenRouterChat(messages, onFallback);
    return { text: result.text, model: result.model };
  }

  let response: Response;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 35000);
  try {
    response = await fetch(`${API_BASE_URL}/chat`, {
      method: 'POST',
      headers: authHeaders(),
      signal: controller.signal,
      body: JSON.stringify({ messages }),
    });
    // Chat may remain open beyond the short access-token lifetime. Refresh
    // once on 401, then retry with the rotated token before showing an AI
    // failure to the user.
    if (response.status === 401) {
      const refreshed = await refreshSession();
      if (refreshed?.token) {
        response = await fetch(`${API_BASE_URL}/chat`, {
          method: 'POST',
          headers: authHeaders(),
          signal: controller.signal,
          body: JSON.stringify({ messages }),
        });
      }
    }
  } catch {
    window.clearTimeout(timeout);
    if (controller.signal.aborted) {
      throw new Error('The AI request timed out. Please try again.');
    }
    throw new Error('The AI service could not be reached. Check your connection and try again.');
  }

  let json: any;
  try {
    json = await response.json();
  } catch {
    if (controller.signal.aborted) {
      throw new Error('The AI request timed out. Please try again.');
    }
    throw new Error(`The AI service returned an invalid response (HTTP ${response.status}).`);
  } finally {
    window.clearTimeout(timeout);
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error(`The AI service returned an invalid response (HTTP ${response.status}).`);
  }
  if (response.status === 401) {
    throw new Error('Your session has expired. Please sign in again, then retry your message.');
  }
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get('Retry-After'));
    const waitMessage = Number.isFinite(retryAfter) && retryAfter > 0
      ? ` Please try again in about ${Math.ceil(retryAfter / 60)} minute${retryAfter >= 120 ? 's' : ''}.`
      : ' Please try again later.';
    throw new Error(`${json.message || 'The AI chat limit has been reached.'}${waitMessage}`);
  }
  if (!response.ok || !json.success) throw new Error(json.message || `The AI request failed (HTTP ${response.status}).`);
  if (json.source !== 'gemini' || typeof json.data?.text !== 'string' || !json.data.text.trim()) {
    throw new Error('The AI service returned an invalid response. Please try again.');
  }
  return json.data as { text: string; model: string };
}
