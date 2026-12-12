import type { Client as WorkspaceClient } from '../types';
import { CLIENTS, DOCS, FILES, TPL, TASKS, seedThreads } from '../data/seed';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  practiceType: string;
  membershipNo?: string | null;
  role: string;
  onboardingComplete: boolean;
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

export interface SupportedCountry {
  id: string;
  country_code: string;
  country_name: string;
  currency_code: string;
}

export interface FilingType {
  id: string;
  country_id: string;
  code: string;
  name: string;
  description: string;
  filing_category: string;
  output_format: string;
  accepted_file_types: string[];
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
  extractedData?: Record<string, unknown>;
}

export interface TelegramMessage {
  id: string;
  client_id: string;
  provider_message_id: string;
  direction: 'inbound' | 'outbound';
  chat_id: string;
  body: string;
  message_type: string;
  delivery_status: string;
  created_at: string;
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

export interface TelegramPreview {
  client_id: string;
  body: string;
  message_type: string;
  direction: 'inbound' | 'outbound';
  created_at: string;
}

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

export interface ClientPortalAccess {
  enabled: boolean;
  linked: boolean;
  email: string | null;
  createdAt: string | null;
  status: 'account_created' | 'invitation_pending' | 'invitation_expired' | 'paused' | 'revoked' | 'pending' | 'not_started';
  invitation?: { status: string; link: string; expiresAt: string } | null;
  portalLink: string | null;
  telegramLinked: boolean;
  warning?: string | null;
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

export interface DocumentTreeEntry {
  name: string;
  type: 'folder' | 'file';
  documentId?: string;
  category?: string;
  versionCount?: number;
  size?: number;
  modifiedAt: string;
  extraction?: { status: string; currentVersion: number | null; approvedVersion: number | null; score: number | null };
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
  document?: { id: string; file_name: string; category: string; extracted_data: Record<string, unknown> | null; extraction_status: string | null; current_extraction_version: number | null } | null;
  extractionEnvelope?: { fields?: Record<string, { page?: number | null; raw_text?: string | null; confidence?: number | null; bbox?: number[] | null; method?: string | null }>; warnings?: Array<string | { message?: string }>; overall_score?: { review_score?: number | null } } | null;
}

export interface ExtractionReviewSession {
  id: string;
  client_id: string;
  status: 'active' | 'completed' | 'cancelled';
  created_at: string;
  updated_at: string;
  items: ExtractionReviewQueueItem[];
}

export interface ExtractionFieldAlias {
  id: string | null;
  aliasLabel: string;
  canonicalField: string;
  source: 'system' | 'practice';
}

export interface InvoiceDuplicate {
  id: string;
  invoiceNumber: string | null;
  vendorName: string | null;
  vendorGstin?: string | null;
  data: Record<string, unknown>;
}

export class ExtractionRequestError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
    this.name = 'ExtractionRequestError';
  }
}

export class InvoiceReviewError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string, readonly data?: Record<string, unknown>) {
    super(message);
    this.name = 'InvoiceReviewError';
  }
  readonly retryable = false;
}

export const BACKEND_CONNECTING_MESSAGE = 'This demo works locally and does not connect to a backend.';

const demoUser: AuthUser = {
  id: 'orvexa-demo-user',
  name: 'Demo Practice',
  email: 'demo@example.test',
  practiceType: 'Chartered Accountancy',
  membershipNo: 'DEMO-0000',
  role: 'Managing Partner',
  onboardingComplete: true,
};

function createClientRecords(): WorkspaceClient[] {
  return CLIENTS.map(client => ({ ...client, alias: [...client.alias], svc: [...client.svc] }));
}

function createDocumentRecords(): DocumentItem[] {
  return FILES.map(file => {
  const client = CLIENTS.find(item => item.id === file.client)!;
  return {
    id: file.id,
    clientId: client.id,
    clientName: client.name,
    fileName: file.name,
    fileType: file.name.split('.').pop() || 'pdf',
    fileSize: `${file.size} KB`,
    category: file.bucket,
    source: 'Demo workspace',
    status: file.bucket === 'Extracted' ? 'ai_extracted' : 'uploaded',
    uploadDate: file.at.toISOString(),
    created_at: file.at.toISOString(),
    confidenceScore: 0.88,
    extractedData: { period: 'April 2026', source: 'Fictional demo record' },
  };
  });
}

const clientRecords = createClientRecords();
const documentRecords = createDocumentRecords();
const accessByClient = new Map<string, ClientPortalAccess>();
const messagesByClient = new Map<string, TelegramMessage[]>();
function createTemplates(): MessageTemplate[] {
  return TPL.map(item => ({
  id: item.id,
  template_key: item.id,
  user_id: null,
  source: 'default',
  country_code: 'IN',
  name: item.name,
  cat: item.cat,
  body: item.body,
  protected: item.protected,
  }));
}
const templates = createTemplates();
const schedules: TelegramMessageSchedule[] = [];
const cleanupJobs: StorageCleanupJob[] = [];
let reviewSession: ExtractionReviewSession | null = null;
let sequence = 1;

export function resetDemoServices() {
  clientRecords.splice(0, clientRecords.length, ...createClientRecords());
  documentRecords.splice(0, documentRecords.length, ...createDocumentRecords());
  accessByClient.clear();
  messagesByClient.clear();
  templates.splice(0, templates.length, ...createTemplates());
  schedules.splice(0);
  cleanupJobs.splice(0);
  reviewSession = null;
  sequence = 1;
}

function clientById(clientId: string) {
  return clientRecords.find(client => client.id === clientId) || clientRecords[0];
}

function toApiClient(client: WorkspaceClient) {
  return {
    ...client,
    entityType: client.entityType || 'Individual',
    entity_type: client.entityType || 'Individual',
    email: client.contact,
    status: 'active',
    assignedCA: 'Demo Practice',
    filingStatus: 'In progress',
    countryName: client.country,
    country_name: client.country,
    country_id: client.countryId || 'IN',
    currencyCode: client.cur,
    currency_code: client.cur,
    filing_types: client.filingTypes || client.svc,
  };
}

function toDocumentItem(file: DocumentTreeEntry, clientId: string): DocumentItem[] {
  if (file.type === 'folder') return (file.children || []).flatMap(child => toDocumentItem(child, clientId));
  const client = clientById(clientId);
  return [{
    id: file.documentId || file.name,
    clientId,
    clientName: client.name,
    fileName: file.name,
    fileType: file.name.split('.').pop() || 'pdf',
    fileSize: `${file.size || 256} KB`,
    category: file.category || 'General',
    source: 'Demo workspace',
    status: file.extraction?.status || 'uploaded',
    uploadDate: file.modifiedAt,
    created_at: file.modifiedAt,
    confidenceScore: file.extraction?.score || 0.91,
    extractedData: { note: 'Sample extracted fields for demonstration.' },
  }];
}

function makeDocumentTree(clientId: string): DocumentTreeEntry[] {
  const selectedClient = clientById(clientId);
  const records = documentRecords.filter(file => file.clientId === selectedClient.id);
  const byBucket = new Map<string, DocumentTreeEntry[]>();
  for (const file of records) {
    const bucket = ['Raw', 'Extracted', 'Generated'].includes(file.category) ? file.category : 'Raw';
    const entries = byBucket.get(bucket) || [];
    entries.push({
      name: file.fileName,
      type: 'file',
      documentId: file.id,
      category: file.category,
      size: 256 * 1024,
      modifiedAt: file.uploadDate,
      extraction: {
        status: file.status === 'ai_extracted' ? 'ai_extracted' : 'not_extracted',
        currentVersion: file.status === 'ai_extracted' ? 1 : null,
        approvedVersion: null,
        score: file.confidenceScore,
      },
    });
    byBucket.set(bucket, entries);
  }
  return Array.from(byBucket, ([name, children]) => ({
    name,
    type: 'folder' as const,
    modifiedAt: new Date().toISOString(),
    children,
  }));
}

function messagesFor(clientId: string): TelegramMessage[] {
  const existing = messagesByClient.get(clientId);
  if (existing) return existing;
  const seeded = (seedThreads()[clientId] || []).map((message, index) => ({
    id: `demo-message-${clientId}-${index}`,
    client_id: clientId,
    provider_message_id: `demo-${clientId}-${index}`,
    direction: message.f === 'cl' ? 'inbound' as const : 'outbound' as const,
    chat_id: `demo-chat-${clientId}`,
    body: message.t,
    message_type: 'text',
    delivery_status: 'sent',
    created_at: message.at.toISOString(),
  }));
  messagesByClient.set(clientId, seeded);
  return seeded;
}

const filingTypes: FilingType[] = [
  { id: 'demo-gstr1', country_id: 'IN', code: 'GSTR1', name: 'GSTR-1', description: 'Sample outward supplies summary', filing_category: 'GST', output_format: 'JSON', accepted_file_types: ['JSON', 'XLSX'] },
  { id: 'demo-gstr3b', country_id: 'IN', code: 'GSTR3B', name: 'GSTR-3B', description: 'Sample monthly GST summary', filing_category: 'GST', output_format: 'JSON', accepted_file_types: ['JSON', 'XLSX'] },
  { id: 'demo-gstr2b', country_id: 'IN', code: 'GSTR2B', name: 'GSTR-2B reconciliation', description: 'Sample invoice reconciliation', filing_category: 'GST', output_format: 'XLSX', accepted_file_types: ['XLSX'] },
  { id: 'demo-itr', country_id: 'IN', code: 'ITR', name: 'ITR computation', description: 'Sample tax computation worksheet', filing_category: 'Income Tax', output_format: 'XLSX', accepted_file_types: ['XLSX'] },
  { id: 'demo-register', country_id: 'IN', code: 'REGISTER', name: 'Sales & purchase register', description: 'Sample client invoice register', filing_category: 'GST', output_format: 'XLSX', accepted_file_types: ['XLSX', 'CSV'] },
];

export async function apiGetMe() { return { success: true, user: demoUser }; }
export async function apiGetMeWithToken(_token: string) { return { success: true, user: demoUser }; }
export async function apiLogin(_email: string, _password: string) { return { success: true, token: 'demo-session', user: demoUser }; }
export async function apiSignup(_data: unknown) { return { success: true, token: 'demo-session', user: demoUser }; }
export async function apiVerifyEmailOtp(_verificationId: string, _code: string) { return { success: true, message: 'Demo verification complete.' }; }
export async function apiResendEmailOtp(_verificationId: string, email: string) { return { success: true, email, verificationId: 'demo-verification', expiresIn: 600 }; }
export async function apiForgotPassword(_email: string) { return { success: true, message: 'Password recovery is simulated in this demo.' }; }
export async function apiVerifyAccountDeletionPassword(_password: string) { return { success: true, challenge: 'demo-challenge', message: 'Demo confirmation accepted.' }; }
export async function apiConfirmAccountDeletion(_challenge: string, _confirmation: string) { return { success: true, message: 'Demo workspace reset.' }; }
export async function apiUpdateProfile(data: Partial<AuthUser>) { return { success: true, message: 'Demo profile updated.', user: { ...demoUser, ...data } }; }
export async function apiCompleteOnboarding() { return { success: true }; }

export async function fetchSupportedCountries(): Promise<SupportedCountry[]> {
  return [{ id: 'IN', country_code: 'IN', country_name: 'India', currency_code: 'INR' }];
}
export async function fetchFilingTypes(countryId: string, _signal?: AbortSignal): Promise<FilingType[]> {
  return countryId === 'IN' ? filingTypes.map(item => ({ ...item })) : [];
}

export async function fetchClients() { return clientRecords.map(toApiClient); }
export async function createClient(data: Partial<WorkspaceClient>) {
  const id = `demo-client-new-${sequence++}`;
  const name = data.name?.trim() || 'New sample client';
  const client: WorkspaceClient = {
    id, name, entityType: data.entityType || 'Individual',
    short: name.split(' ').map(part => part[0] || '').join('').slice(0, 3).toUpperCase(),
    city: data.city || 'Mumbai', country: data.country || 'India', countryId: data.countryId || 'IN',
    cur: 'INR', gstin: data.gstin || `DEMO-GST-NEW-${sequence}`,
    pan: data.pan || `DEMO-PAN-NEW-${sequence}`, svc: data.svc || data.filingTypes || ['GST'],
    filingTypes: data.filingTypes || data.svc || ['GST'], contact: data.contact || (data as Partial<WorkspaceClient> & { email?: string }).email || 'new-client@example.test',
    phone: data.phone || '+91 00000 00000', fee: data.fee || 5000,
    tone: 'Professional', alias: [],
  };
  clientRecords.unshift(client);
  return toApiClient(client);
}
export async function updateClient(clientId: string, data: Partial<WorkspaceClient>) {
  const index = clientRecords.findIndex(client => client.id === clientId);
  if (index < 0) throw new Error('Sample client was not found.');
  const formData = data as Partial<WorkspaceClient> & { email?: string };
  clientRecords[index] = {
    ...clientRecords[index],
    ...data,
    contact: formData.contact || formData.email || clientRecords[index].contact,
    svc: data.svc || data.filingTypes || clientRecords[index].svc,
    filingTypes: data.filingTypes || data.svc || clientRecords[index].filingTypes,
  };
  return toApiClient(clientRecords[index]);
}
export async function deleteClient(clientId: string) {
  const client = clientById(clientId);
  const index = clientRecords.findIndex(item => item.id === clientId);
  if (index >= 0) clientRecords.splice(index, 1);
  for (let item = documentRecords.length - 1; item >= 0; item -= 1) {
    if (documentRecords[item].clientId === clientId) documentRecords.splice(item, 1);
  }
  messagesByClient.delete(clientId);
  accessByClient.delete(clientId);
  return { id: clientId, name: client.name, deletionJobId: `demo-cleanup-${clientId}`, deletionStatus: 'completed' };
}

export async function fetchClientPortalAccess(clientId: string): Promise<ClientPortalAccess> {
  return accessByClient.get(clientId) || {
    enabled: false, linked: false, email: clientById(clientId).contact, createdAt: null,
    status: 'not_started', portalLink: null, telegramLinked: true,
  };
}
export async function inviteClientToPortal(clientId: string) {
  const client = clientById(clientId);
  const link = `${window.location.origin}/demo-client-portal/${encodeURIComponent(clientId)}`;
  accessByClient.set(clientId, { enabled: true, linked: true, email: client.contact, createdAt: new Date().toISOString(), status: 'invitation_pending', portalLink: link, telegramLinked: true });
  return { email: client.contact, link, expiresAt: null, status: 'invitation_pending' };
}
export async function revokeClientPortalAccess(clientId: string) {
  accessByClient.set(clientId, { enabled: false, linked: false, email: clientById(clientId).contact, createdAt: null, status: 'revoked', portalLink: null, telegramLinked: true });
}
export async function updateClientPortalAccess(clientId: string, action: 'pause' | 'resume') {
  const previous = await fetchClientPortalAccess(clientId);
  const status = action === 'pause' ? 'paused' : 'invitation_pending';
  accessByClient.set(clientId, { ...previous, enabled: action === 'resume', status });
  return { status, active: action === 'resume' };
}
export async function sendClientPortalLinkToTelegram(clientId: string) {
  const invite = await inviteClientToPortal(clientId);
  return { accountCreated: false, link: invite.link };
}

export async function fetchDocuments(clientId?: string): Promise<DocumentItem[]> {
  return documentRecords.filter(item => !clientId || item.clientId === clientId).map(item => ({ ...item }));
}
export async function fetchClientDocuments(clientId: string, _signal?: AbortSignal): Promise<DocumentItem[]> {
  return fetchDocuments(clientId);
}
export async function fetchClientDocumentTree(clientId: string, _signal?: AbortSignal) {
  return { clientId, clientName: clientById(clientId).name, entries: makeDocumentTree(clientId) };
}
export async function fetchCloudDocumentFile(documentId: string, _versionId?: string, _signal?: AbortSignal) {
  return new Blob([`Orvexa demo sample file\nDocument: ${documentId}\nNo real client data is stored in this file.`], { type: 'text/plain' });
}
export async function fetchDocumentPreview(documentId: string, _signal?: AbortSignal) {
  return fetchCloudDocumentFile(documentId);
}
export function getDocumentFileUrl(documentId: string) {
  return `demo-local://documents/${encodeURIComponent(documentId)}`;
}
export async function uploadDocument(payload: { clientId: string; fileName: string; fileType: string; category: string; assessmentYear?: string; fileBase64?: string; source?: string; signal?: AbortSignal }) {
  const client = clientById(payload.clientId);
  const id = `demo-upload-${sequence++}`;
  const createdAt = new Date().toISOString();
  const item: DocumentItem = {
    id, clientId: client.id, clientName: client.name, fileName: payload.fileName,
    fileType: payload.fileType, fileSize: '256 KB', category: payload.category,
    source: 'Demo upload', status: 'uploaded', created_at: createdAt, uploadDate: createdAt,
    confidenceScore: 0.87, extractedData: { sample: true },
  };
  documentRecords.unshift(item);
  return { data: { id, client_id: client.id, file_name: payload.fileName, file_size_kb: 256, created_at: createdAt }, source: 'demo', message: 'Sample file added to this browser session.' };
}
export async function deleteCloudDocument(documentId: string): Promise<StorageCleanupJob> {
  const index = documentRecords.findIndex(item => item.id === documentId);
  if (index >= 0) documentRecords.splice(index, 1);
  const job: StorageCleanupJob = { id: `demo-cleanup-${documentId}`, target_type: 'document', status: 'completed', attempt_count: 1, created_at: new Date().toISOString(), completed_at: new Date().toISOString(), message: 'Sample document removed from the demo.' };
  cleanupJobs.unshift(job);
  return job;
}
export async function fetchDocumentVersions(documentId: string): Promise<DocumentVersionItem[]> {
  const file = documentRecords.find(item => item.id === documentId);
  return [{ id: `demo-version-${documentId}-1`, version_number: 1, file_name: file?.fileName || 'sample-document.pdf', file_type: file?.fileType || 'pdf', file_size_kb: 256, mime_type: 'application/pdf', created_at: file?.uploadDate || new Date().toISOString() }];
}
export async function replaceCloudDocumentVersion(documentId: string, fileName: string, fileType: string, _fileBase64: string) {
  const item = documentRecords.find(record => record.id === documentId);
  if (!item) throw new Error('Sample document was not found.');
  item.fileName = fileName;
  item.fileType = fileType;
  return { id: `demo-version-${documentId}-2`, version_number: 2, file_name: fileName, file_type: fileType, file_size_kb: 256, mime_type: null, created_at: new Date().toISOString() };
}
export async function updateCloudDocumentDetails(documentId: string, details: { fileName: string; category: string }) {
  const item = documentRecords.find(record => record.id === documentId);
  if (!item) throw new Error('Sample document was not found.');
  item.fileName = details.fileName;
  item.category = details.category;
}
export async function fetchStorageCleanupJob(jobId: string) {
  return cleanupJobs.find(job => job.id === jobId) || { id: jobId, target_type: 'document', status: 'completed', attempt_count: 1, created_at: new Date().toISOString(), completed_at: new Date().toISOString(), message: 'Demo cleanup complete.' } as StorageCleanupJob;
}
export async function fetchStorageCleanupJobs() { return cleanupJobs.map(job => ({ ...job })); }
export async function retryStorageCleanupJob(jobId: string) { if (!cleanupJobs.some(job => job.id === jobId)) throw new Error('Sample cleanup job was not found.'); }
export async function startStoredDocumentExtraction(documentId: string, category = 'GST') {
  const result = await processDocumentExtraction(documentId, category);
  return {
    ...result,
    data: {
      ...result.data,
      extraction_version: { version_number: 1 },
    },
  };
}

export async function searchCloudDocuments(query: string, _signal?: AbortSignal) {
  const normalized = query.toLowerCase();
  return documentRecords.filter(item => item.fileName.toLowerCase().includes(normalized) || item.clientName.toLowerCase().includes(normalized))
    .slice(0, 5).map(item => ({ documentId: item.id, clientId: item.clientId, clientName: item.clientName, fileName: item.fileName, size: 256, modifiedAt: item.uploadDate }));
}
export async function searchTelegramMessages(query: string, _signal?: AbortSignal) {
  const normalized = query.toLowerCase();
  return Array.from(messagesByClient.values()).flat().filter(message => message.body.toLowerCase().includes(normalized)).slice(0, 5).map(message => ({
    id: message.id, clientId: message.client_id, clientName: clientById(message.client_id).name, body: message.body, createdAt: message.created_at,
  }));
}
export async function fetchNotifications() {
  const data: NotificationItem[] = [
    { id: 'demo-notification-1', event_type: 'document.received', title: 'Sample document received', message: 'A sample invoice is ready for review.', entity_type: 'document', entity_id: DOCS[0]?.id || null, created_at: new Date().toISOString() },
    { id: 'demo-notification-2', event_type: 'deadline.upcoming', title: 'Upcoming sample deadline', message: 'A sample compliance task is due soon.', entity_type: 'deadline', entity_id: TASKS[0]?.id || null, created_at: new Date(Date.now() - 3600000).toISOString() },
  ];
  return { data, unreadCount: data.length };
}
export async function markNotificationsRead() { return; }

export async function fetchTelegramStatus(): Promise<TelegramStatus> {
  return {
    connected: true,
    bot: { username: 'orvexa_demo_bot', name: 'Orvexa Demo' },
    message: 'All messaging actions are simulated locally.',
    diagnostics: {
      expectedWebhookUrl: null, webhookUrl: null, webhookMatchesThisService: null,
      webhookPendingUpdates: 0, webhookLastError: null, telegramSchemaReady: true,
      clientPortalInvitesReady: true, storageBucket: null, storageBucketReady: true,
      webhookAutoConfigureEnabled: false, webhookIngress: 'unconfigured', warnings: [],
    },
  };
}
export async function createTelegramLink(clientId: string) { return { link: `${window.location.origin}/demo-telegram/${encodeURIComponent(clientId)}`, expiresAt: new Date(Date.now() + 86400000).toISOString() }; }
export async function fetchTelegramMessages(clientId: string) { return { linked: true, messages: messagesFor(clientId).map(message => ({ ...message })) }; }
export async function sendTelegramMessage(clientId: string, text: string, _requestId?: string) {
  const message: TelegramMessage = { id: `demo-message-${sequence++}`, client_id: clientId, provider_message_id: `demo-out-${sequence}`, direction: 'outbound', chat_id: `demo-chat-${clientId}`, body: text, message_type: 'text', delivery_status: 'sent', created_at: new Date().toISOString() };
  messagesFor(clientId).push(message);
  return message;
}
export async function editTelegramMessage(clientId: string, messageId: string, text: string) {
  const message = messagesFor(clientId).find(item => item.id === messageId);
  if (!message) throw new Error('Sample message was not found.');
  message.body = text;
  return { ...message };
}
export async function deleteTelegramMessage(clientId: string, messageId: string) {
  messagesByClient.set(clientId, messagesFor(clientId).filter(item => item.id !== messageId));
  return { id: messageId, unsentFromTelegram: true };
}
export async function fetchTelegramUnread() { return { counts: {}, total: 3 }; }
export async function fetchTelegramPreviews() {
  return Object.fromEntries(clientRecords.slice(0, 12).map(client => {
    const thread = messagesFor(client.id);
    const message = thread[thread.length - 1];
    return [client.id, { client_id: client.id, body: message.body, message_type: message.message_type, direction: message.direction, created_at: message.created_at }];
  }));
}
export async function markTelegramClientRead(_clientId: string) { return; }
export async function fetchWhatsAppMessages() { return []; }
export async function fetchWhatsAppStatus() { return { connected: true, configured: true, message: 'Messages are simulated in this demo.' }; }
export async function sendWhatsAppManualMessage(clientId: string, _phone: string, message: string) { await sendTelegramMessage(clientId, message); }
export async function fetchComplianceTasks() {
  return TASKS.map(task => ({ id: task.id, clientId: task.client, clientName: clientById(task.client).name, formType: task.name, dueDate: task.due.toISOString(), status: 'in_progress', progress: 50, assignedTo: 'Demo Practice' }));
}

export async function fetchTemplates() { return templates.map(item => ({ ...item })); }
export async function createTemplate(data: { name: string; cat: string; body: string }) {
  const template = { id: `demo-template-${sequence++}`, template_key: null, user_id: demoUser.id, source: 'private' as const, country_code: 'IN', ...data };
  templates.unshift(template);
  return { ...template };
}
export async function updateTemplate(templateId: string, data: Partial<MessageTemplate>) {
  const item = templates.find(template => template.id === templateId);
  if (!item) throw new Error('Sample template was not found.');
  Object.assign(item, data);
  return { ...item };
}
export async function deleteTemplate(templateId: string) {
  const index = templates.findIndex(template => template.id === templateId);
  if (index >= 0) templates.splice(index, 1);
}
export async function fetchSupportedCountryTimezones(): Promise<SupportedCountryTimezone[]> {
  return [{ country_id: 'IN', country_code: 'IN', country_name: 'India', timezone_name: 'Asia/Kolkata', is_default: true }];
}
export async function fetchTelegramSchedules() { return schedules.map(item => ({ ...item })); }
export async function createTelegramSchedule(data: { clientId: string; templateId?: string; messageBody: string; repeatMode: 'once' | 'daily'; timezoneName: string; scheduledLocal?: string; localTime?: string }) {
  const client = clientById(data.clientId);
  const schedule: TelegramMessageSchedule = {
    id: `demo-schedule-${sequence++}`, client_id: client.id, template_id: data.templateId || null,
    message_body: data.messageBody, repeat_mode: data.repeatMode, timezone_name: data.timezoneName,
    scheduled_at: data.scheduledLocal || null, local_time: data.localTime || null,
    next_run_at: data.scheduledLocal || new Date(Date.now() + 86400000).toISOString(),
    status: 'active', attempt_count: 0, occurrence_count: 0, last_sent_at: null, last_error: null,
    created_at: new Date().toISOString(), client: { id: client.id, name: client.name, country_id: 'IN' },
  };
  schedules.unshift(schedule);
  return { ...schedule };
}
export async function cancelTelegramSchedule(scheduleId: string) {
  const item = schedules.find(schedule => schedule.id === scheduleId);
  if (item) item.status = 'cancelled';
}
export async function retryTelegramSchedule(scheduleId: string) {
  const item = schedules.find(schedule => schedule.id === scheduleId);
  if (!item) throw new Error('Sample reminder was not found.');
  item.status = 'active';
}
export async function sendChatMessage(
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  _onFallback?: (progress: { attempt: number; maxAttempts: number; nextModel: string; failedModel: string; reason: string; waitMs: number }) => void,
) {
  const question = messages[messages.length - 1]?.content.toLowerCase() || '';
  if (question.includes('client')) return { text: `This demo workspace has ${clientRecords.length} fictional clients. Try opening the Clients page to browse or add a sample record.`, model: 'Orvexa demo assistant' };
  if (question.includes('deadline') || question.includes('due')) return { text: `${TASKS.filter(task => task.due.getTime() < Date.now()).length} sample tasks are past their due date. Open Deadlines to review the checklist.`, model: 'Orvexa demo assistant' };
  if (question.includes('invoice') || question.includes('document')) return { text: `${DOCS.length} sample invoice records are available. Open Invoice Extraction to review the queue.`, model: 'Orvexa demo assistant' };
  return { text: 'I can help you explore sample clients, invoices, deadlines, and review queues. Try asking “show clients” or “what is due this week?”.', model: 'Orvexa demo assistant' };
}

export async function processDocumentExtraction(documentId: string, category: string, _signal?: AbortSignal, _assessmentYear?: string, _pdfPassword?: string) {
  const document = documentRecords.find(item => item.id === documentId);
  const data = category === 'GST'
    ? { supplier_name: document?.clientName || 'Sample Supplier', invoice_number: `DEMO-${sequence++}`, invoice_date: '2026-04-15', taxable_value: 25000, gst_rate: 18, total_amount: 29500 }
    : { document_type: category, client_name: document?.clientName || 'Demo Client', assessment_year: '2026-27', total_amount: 25000 };
  const fields = Object.fromEntries(Object.keys(data).map(key => [key, { confidence: 0.92, raw_text: 'Sample value', method: 'demo' }]));
  return {
    success: true,
    data: {
      extracted_data: data,
      category,
      confidence: 0.92,
      extraction_version: { version_number: 1 },
      extraction_envelope: { fields, warnings: ['Sample extraction only; verify before use.'], overall_score: { review_score: 0.92 } },
    },
    extraction_envelope: { fields, warnings: ['Sample extraction only; verify before use.'], overall_score: { review_score: 0.92 } },
    message: 'Sample extraction completed.',
  };
}
export async function startExtractionReviewSession(clientId: string) {
  reviewSession = { id: `demo-review-${clientId}`, client_id: clientId, status: 'active', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), items: [] };
  return { id: reviewSession.id, client_id: clientId, status: 'active' as const };
}
export async function appendExtractionReviewSessionItems(sessionId: string, items: Array<{ documentId?: string | null; sourceKind: 'upload' | 'cloud'; fileName: string; category: string; assessmentYear?: string | null }>) {
  if (!reviewSession || reviewSession.id !== sessionId) throw new Error('Demo review queue is unavailable.');
  const additions = items.map((item, index): ExtractionReviewQueueItem => ({
    id: `demo-review-item-${sequence++}`, document_id: item.documentId || null, queue_order: reviewSession!.items.length + index,
    source_kind: item.sourceKind, file_name: item.fileName, category: item.category,
    assessment_year: item.assessmentYear || null, status: 'queued', error_message: null,
  }));
  reviewSession.items.push(...additions);
  return additions;
}
export async function fetchActiveExtractionReviewSession() { return reviewSession; }
export async function updateExtractionReviewSessionItem(sessionId: string, itemId: string, update: { status: ExtractionReviewQueueItem['status']; documentId?: string | null; errorMessage?: string }) {
  const item = reviewSession?.id === sessionId ? reviewSession.items.find(entry => entry.id === itemId) : undefined;
  if (!item) throw new Error('Demo review item was not found.');
  Object.assign(item, { status: update.status, document_id: update.documentId || item.document_id, error_message: update.errorMessage || null });
  return { ...item };
}
export async function cancelExtractionReviewSession(_sessionId: string) { if (reviewSession) reviewSession.status = 'cancelled'; }
export async function fetchExtractionFieldAliases(_category: string) { return { aliases: [], canonicalFields: ['supplier_name', 'invoice_number', 'invoice_date', 'taxable_value', 'gst_rate', 'total_amount'] }; }
export async function saveExtractionFieldAlias(input: { category: string; aliasLabel: string; canonicalField: string }) { return { id: `demo-alias-${sequence++}`, aliasLabel: input.aliasLabel, canonicalField: input.canonicalField, source: 'practice' as const }; }
export async function deleteExtractionFieldAlias(_aliasId: string) { return; }
export async function verifyDocumentExtraction(_documentId: string, _verifiedBy?: string, _correctedData?: Record<string, unknown>) { return { success: true, message: 'Sample review saved in this browser session.' }; }
export async function approveInvoiceReview(documentId: string, fields: Record<string, unknown>, _existingInvoiceId?: string) {
  return {
    success: true,
    message: `Sample invoice ${String(fields.invoice_number || documentId)} approved in the demo.`,
    data: { invoice: null, reviewedData: fields },
    code: 'APPROVED',
  };
}
export async function fetchExtractionVersions(documentId: string) {
  return { document: { id: documentId, client_id: '', category: 'GST', extraction_status: 'approved', current_extraction_version: 1, approved_extraction_version: 1 }, versions: [] };
}
export async function compareExtractionVersions(_documentId: string, _from: number, _to: number) { return { comparison: { changedFieldPaths: [], changes: [] }, from: {}, to: {} }; }
export async function restoreExtractionVersion(_documentId: string, _versionNumber: number, _expectedCurrentVersion: number) { return { id: 'demo-version', version_number: 1, version_kind: 'restore', data: {}, provider_score: null, computed_score: null, schema_version: 'demo', created_by: null, created_at: new Date().toISOString() }; }
export async function fetchTelegramUnreadCount() { return { counts: {}, total: 3 }; }
export async function createTelegramLinkUnused() { return { link: '', expiresAt: new Date().toISOString() }; }

export async function generateNoticeResponse(payload: { clientId: string; noticeText: string; section?: string }) {
  return {
    success: true,
    source: 'demo',
    data: {
      draftText: `Sample draft for ${clientById(payload.clientId).name}.\n\nThis is generated locally from demo data only. Review the notice, facts, and applicable rules before use.\n\nNotice excerpt: ${payload.noticeText.slice(0, 500)}`,
      model: 'Orvexa demo assistant',
    },
  };
}
