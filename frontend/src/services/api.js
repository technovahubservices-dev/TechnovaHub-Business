import axios from 'axios';
import { googleProfileLocationPath } from './googleProfilePath.js';
import { waitForApiReady } from './authReliability.js';

const sessionKey = 'technovahub.session';
let token = readSession();
let onExpired;

function readSession() {
  try { return window.sessionStorage.getItem(sessionKey); } catch { return null; }
}

export function setSession(value) {
  token = value;
  try {
    if (value) window.sessionStorage.setItem(sessionKey, value);
    else window.sessionStorage.removeItem(sessionKey);
  } catch { /* The current page can still use the in-memory session. */ }
}

export const getSession = () => token;

export function listenForExpiry(handler) {
  onExpired = handler;
  return () => { if (onExpired === handler) onExpired = undefined; };
}

function expireSession(expectedToken) {
  if (expectedToken && expectedToken === token) {
    setSession(null);
    onExpired?.();
  }
}

export function watchTokenExpiry(currentToken) {
  if (!currentToken) return undefined;
  let expiresAt;
  try {
    const payload = currentToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    expiresAt = JSON.parse(atob(payload)).exp * 1000;
  } catch { return undefined; }
  if (!Number.isFinite(expiresAt)) return undefined;
  let timer;
  function check() {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) expireSession(currentToken);
    else timer = window.setTimeout(check, Math.min(remaining, 2_147_483_647));
  }
  timer = window.setTimeout(check, 0);
  return () => window.clearTimeout(timer);
}

const apiOrigin = (import.meta.env.VITE_API_URL ?? '').trim().replace(/\/+$/, '');

function requestId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `web-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const api = axios.create({
  baseURL: apiOrigin ? `${apiOrigin}/api` : '/api',
  timeout: 15_000,
});

api.interceptors.request.use((config) => {
  if (token && !config.publicRequest) {
    config.headers.set('Authorization', `Bearer ${token}`);
    config.sessionToken = token;
  }
  config.headers.set('X-Request-ID', requestId());
  return config;
});

api.interceptors.response.use(undefined, (error) => {
  if (error.response?.status === 401) expireSession(error.config?.sessionToken);
  return Promise.reject(error);
});

export function apiMessage(error, fallback) {
  if (error?.isAuthReadinessTimeout || error?.code === 'auth_readiness_timeout') return 'The authentication service is still starting. Please wait a few seconds and try again.';
  if (!error.response) return error.code === 'ECONNABORTED'
    ? (/\/auth\/(login|register)$/.test(error.config?.url || '')
      ? 'The sign-in request timed out before the API confirmed a result. Please wait for the service and try again.'
      : 'The API took too long to respond. Please try again.')
    : 'Unable to reach the API. Check your connection and try again.';
  if ([502, 503, 504].includes(error.response.status)) return 'The API is temporarily unavailable. Your session was kept; please try again shortly.';
  return typeof error.response.data?.error === 'string' ? error.response.data.error : fallback;
}

export const authApi = {
  waitForReady: async (signal) => waitForApiReady(({ signal: readinessSignal, timeout }) => api.get('/health', { signal: readinessSignal, timeout, publicRequest: true }), { signal }),
  login: async (input) => (await api.post('/auth/login', input, { publicRequest: true, timeout: 45_000 })).data,
  register: async (input) => (await api.post('/auth/register', input, { publicRequest: true, timeout: 45_000 })).data,
  me: async (signal) => (await api.get('/auth/me', { signal })).data.user,
};
export const oauthApi = {
  approve: async (transaction, workspaceId) => (await api.post('/oauth/authorize/approve', { transaction, workspaceId }, { withCredentials: true })).data,
};
export const workspaceApi = {
  list: async (signal) => (await api.get('/workspaces', { signal })).data,
  activate: async (workspaceId) => (await api.post(`/workspaces/${workspaceId}/activate`)).data,
};

export const aiSettingsApi = {
  getReviewReplies: async (signal) => (await api.get('/ai-settings/review-replies', { signal })).data,
  getPublishingStatus: async (signal) => (await api.get('/ai-settings/review-replies/publishing-status', { signal })).data,
  updateReviewReplies: async (input) => (await api.put('/ai-settings/review-replies', input)).data,
  evaluateReview: async (reviewId, connectionId) => (await api.post('/ai-settings/review-replies/evaluate', { reviewId, connectionId })).data,
  processReview: async (reviewId) => (await api.post('/ai-settings/review-replies/process', { reviewId })).data,
  searchReviews: async (reviewerName, date) => (await api.get('/ai-settings/review-replies/reviews/search', { params: { reviewerName, date } })).data,
};

export const googleApi = {
  status: async (signal, connectionId) => (await api.get('/google/status', { signal, ...(connectionId ? { params: { connectionId } } : {}) })).data,
  connect: async (connectionId) => (await api.get('/google/connect', { withCredentials: true, ...(connectionId ? { params: { connectionId } } : {}) })).data.authorizationUrl,
  disconnect: async () => api.delete('/google/disconnect', { withCredentials: true }),
  connections: async (signal) => (await api.get('/google/connections', { signal })).data,
  accounts: async (params, signal) => (await api.get('/google/accounts', { params, signal, timeout: 30_000 })).data,
  locations: async (params, signal) => (await api.get('/google/locations', { params, signal, timeout: 30_000 })).data,
  location: async (target, connectionId, signal) => (await api.get(googleProfileLocationPath(target), { params: { connectionId }, signal })).data,
};
export const instagramApi = {
  status: async (signal) => (await api.get('/instagram/status', { signal })).data,
  diagnostic: async (connectionId, instagramAccountId) => (await api.get('/instagram/connection/diagnostic', { params: { connectionId, instagramAccountId } })).data,
  start: async () => (await api.post('/instagram/oauth/start', undefined, { withCredentials: true })).data.authorizationUrl,
  account: async (connectionId, signal) => (await api.get('/instagram/account', { params: connectionId ? { connectionId } : {}, signal })).data,
  pendingAccounts: async (connectionId, signal) => (await api.get('/instagram/connection/accounts', { params: { connectionId }, signal })).data,
  selectAccount: async (connectionId, accountId) => (await api.post('/instagram/connection/select', { connectionId, accountId })).data,
  disconnect: async (connectionId) => api.delete(`/instagram/connection/${encodeURIComponent(connectionId)}`),
  uploadMedia: async (file, googleConnectionId, onUploadProgress) => { const form = new FormData(); form.append('file', file); form.append('googleConnectionId', googleConnectionId); return (await api.post('/instagram/media', form, { onUploadProgress, timeout: 90_000 })).data; },
  publish: async (input) => (await api.post('/instagram/publish', input, { headers: input.idempotencyKey ? { 'Idempotency-Key': input.idempotencyKey } : undefined })).data,
  schedule: async (input) => (await api.post('/instagram/schedule', input, { headers: input.idempotencyKey ? { 'Idempotency-Key': input.idempotencyKey } : undefined })).data,
  publications: async (signal) => (await api.get('/instagram/publications', { signal })).data,
  publication: async (id, signal) => (await api.get(`/instagram/publications/${id}`, { signal })).data,
  cancel: async (id) => (await api.post(`/instagram/publications/${id}/cancel`)).data,
};
export const googlePostAutomationApi = {
  createDraft: async (input) => (await api.post('/google-post-generation/drafts', input)).data,
  drafts: async (params = {}, signal) => (await api.get('/google-post-generation/drafts', { params, signal })).data,
  getDraft: async (id, params = {}) => (await api.get(`/google-post-generation/drafts/${id}`, { params })).data,
  updateDraft: async (id, input) => (await api.patch(`/google-post-generation/drafts/${id}`, input)).data,
  approveDraft: async (id, input) => (await api.post(`/google-post-generation/drafts/${id}/approve`, input)).data,
  rejectDraft: async (id, input) => (await api.post(`/google-post-generation/drafts/${id}/reject`, input)).data,
  operations: async (params = {}, signal) => (await api.get('/google-post-scheduling/operations', { params, signal })).data,
  settings: async (params = {}, signal) => (await api.get('/google-post-automation/settings', { params, signal })).data,
  updateSettings: async (input) => (await api.patch('/google-post-automation/settings', input)).data,
  consentSettings: async (input) => (await api.post('/google-post-automation/settings/consent', input)).data,
  revokeSettings: async (input) => (await api.post('/google-post-automation/settings/revoke', input)).data,
  branding: async (signal) => (await api.get('/google-post-automation/branding', { signal })).data,
  updateBranding: async ({ businessName, businessAddress, phoneNumber, emailAddress, websiteUrl, tagline, primaryBrandColor, secondaryBrandColor, socialLinks, connectionId, logo, removeLogo = false }) => { const form = new FormData(); for (const [key, value] of Object.entries({ businessName, businessAddress, phoneNumber, emailAddress, websiteUrl, tagline, primaryBrandColor, secondaryBrandColor })) if (value !== undefined) form.append(key, value); if (socialLinks) form.append('socialLinks', JSON.stringify(socialLinks)); if (connectionId) form.append('connectionId', connectionId); if (logo) form.append('logo', logo); if (removeLogo) form.append('removeLogo', 'true'); return (await api.patch('/google-post-automation/branding', form, { timeout: 90_000 })).data; },
  removeBrandingLogo: async () => (await api.delete('/google-post-automation/branding/logo')).data,
  generateWeekly: async (input) => (await api.post('/google-post-generation/weekly', input)).data,
  runWeeklyAutomationTest: async (input) => (await api.post('/google-post-generation/run-weekly-automation-test', input)).data,
  runProductionWeeklyAutomationTest: async (input) => (await api.post('/google-post-generation/run-production-weekly-automation-test', input)).data,
  retryFailedWeeklyGeneration: async (input) => (await api.post('/google-post-generation/weekly-recovery/dec-31-2026', input)).data,
  generateTest: async (input) => (await api.post('/google-post-generation/generate-test', input)).data,
  schedule: async (draftId, input) => (await api.post(`/google-post-scheduling/drafts/${draftId}/schedule`, input)).data,
  cancel: async (operationId, input) => (await api.post(`/google-post-scheduling/operations/${operationId}/cancel`, input)).data,
  reschedule: async (operationId, input) => (await api.post(`/google-post-scheduling/operations/${operationId}/reschedule`, input)).data,
  oneTimeSchedules: async (params = {}, signal) => (await api.get('/google-post-one-time-schedules', { params, signal })).data,
  createOneTimeSchedule: async (input) => (await api.post('/google-post-one-time-schedules', input)).data,
  cancelOneTimeSchedule: async (id, input) => (await api.post(`/google-post-one-time-schedules/${id}/cancel`, input)).data,
  rescheduleOneTimeSchedule: async (id, input) => (await api.post(`/google-post-one-time-schedules/${id}/reschedule`, input)).data,
  media: async (params = {}, signal) => (await api.get('/google-post-media', { params, signal })).data,
  mediaLibrary: async (workspaceId, signal) => (await api.get('/google-post-media/library', { params: { workspaceId }, signal })).data,
  availableMedia: async (workspaceId, signal) => (await api.get('/google-post-media/available', { params: { workspaceId }, signal })).data,
  mediaPreview: async (id, variant = 'thumbnail', signal) => api.get(`/google-post-media/preview/${encodeURIComponent(id)}`, { params: { variant }, responseType: 'blob', signal }),
  approveMedia: async (id) => (await api.patch(`/google-post-media/${encodeURIComponent(id)}/approve`)).data,
  rejectMedia: async (id, reason = '') => (await api.patch(`/google-post-media/${encodeURIComponent(id)}/reject`, { reason })).data,
  uploadMedia: async (input, files, onUploadProgress) => { const form = new FormData(); Object.entries(input).forEach(([key, value]) => form.append(key, value)); files.forEach((file) => form.append('files', file)); return (await api.post(`/google-post-media/batch?businessId=${encodeURIComponent(input.businessId)}`, form, { onUploadProgress })).data; },
};
export const creativeTestingApi = {
  generate: async () => (await api.post('/creative-testing/generate', undefined, { timeout: 180_000 })).data,
};

export const mediaApi = {
  upload: async (file, onUploadProgress, scope = {}) => {
    const form = new FormData();
    Object.entries(scope).forEach(([key, value]) => { if (value) form.append(key, value); });
    form.append('file', file);
    return (await api.post('/media', form, { onUploadProgress, timeout: 90000 })).data;
  },
  remove: async (id) => api.delete(`/media/${id}`),
};

export const catalogApi = {
  list: async (kind, signal) => (await api.get('/catalog', { params: kind ? { kind } : {}, signal })).data,
  googleLocations: async (signal) => (await api.get('/catalog/google-locations', { signal })).data,
  create: async (input) => (await api.post('/catalog', input)).data,
  update: async (id, input) => (await api.patch(`/catalog/${id}`, input)).data,
  remove: async (id) => api.delete(`/catalog/${id}`),
  syncGoogle: async (id, locations) => (await api.post(`/catalog/${id}/sync-google`, { locations })).data,
};
export const managementApi = {
  enquiries: async (signal) => (await api.get('/management/enquiries', { signal })).data,
  createEnquiry: async (input) => (await api.post('/management/enquiries', input)).data,
  updateEnquiry: async (id, status) => (await api.patch(`/management/enquiries/${id}`, { status })).data,
  tasks: async (signal) => (await api.get('/management/tasks', { signal })).data,
  createTask: async (input) => (await api.post('/management/tasks', input)).data,
  updateTask: async (id, status) => (await api.patch(`/management/tasks/${id}`, { status })).data,
};
export const seoApi = { list: async (signal) => (await api.get('/seo/audits', { signal })).data, get: async (id, signal) => (await api.get(`/seo/audits/${id}`, { signal })).data, compare: async (leftId, rightId, signal) => (await api.get('/seo/audits/compare', { params: { leftId, rightId }, signal })).data, updateFindingStatus: async (id, input) => (await api.patch(`/seo/audits/${id}/findings/status`, input)).data, cancel: async (id) => (await api.post(`/seo/audits/${id}/cancel`)).data, export: async (id, format = 'pdf') => api.get(`/seo/audits/${id}/export`, { params: { format }, responseType: 'blob' }), run: async (url, locationId, idempotencyKey) => (await api.post('/seo/audits', { url, ...(locationId ? { locationId } : {}) }, idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined)).data, listSchedules: async (signal) => (await api.get('/seo/schedules', { signal })).data, createSchedule: async (input) => (await api.post('/seo/schedules', input)).data, updateSchedule: async (id, input) => (await api.patch(`/seo/schedules/${id}`, input)).data, removeSchedule: async (id) => (await api.delete(`/seo/schedules/${id}`)).data };
export const reportsApi = { list: async (signal) => (await api.get('/reports', { signal })).data, settings: async (signal) => (await api.get('/reports/settings', { signal })).data, updateSettings: async (settings) => (await api.patch('/reports/settings', settings)).data, updatePostPublishedEmailSettings: async (settings) => (await api.patch('/reports/settings/post-published-email', settings)).data, generate: async (month, target) => (await api.post('/reports', { month, ...target })).data, send: async (month, target) => (await api.post('/reports/send', { month, ...target })).data, retry: async (id) => (await api.post(`/reports/${id}/retry`)).data, testEmail: async () => (await api.post('/reports/test-email')).data, export: async (month, format, target = {}) => api.get('/reports/export', { params: { month, format, ...target }, responseType: 'blob' }) };
export const attributesApi = { get: async (locationId, signal) => (await api.get('/attributes', { params: { locationId }, signal })).data, update: async (locationId, values) => (await api.patch('/attributes', { locationId, values })).data, googleLocations: async (signal) => (await api.get('/attributes/google-locations', { signal })).data, google: async (locationId, signal) => (await api.get('/attributes/google', { params: { locationId }, signal })).data, syncGoogle: async (values, locations) => (await api.post('/attributes/sync-google', { values, locations })).data };
export const googleProfileOnboardingApi = { accounts: async (connectionId) => (await api.get('/google-profile-onboarding/accounts', { params: { connectionId } })).data, categories: async (connectionId, regionCode) => (await api.get('/google-profile-onboarding/categories', { params: { connectionId, regionCode } })).data, diagnose: async (input) => (await api.post('/google-profile-onboarding/matching-diagnostic', input)).data, create: async (input) => (await api.post('/google-profile-onboarding', input)).data, get: async (id) => (await api.get(`/google-profile-onboarding/${id}`)).data, verification: async (id) => (await api.post(`/google-profile-onboarding/${id}/verification`)).data, options: async (id, languageCode) => (await api.post(`/google-profile-onboarding/${id}/verification/options`, { languageCode })).data, startVerification: async (id, method) => (await api.post(`/google-profile-onboarding/${id}/verification/start`, { method })).data, completeVerification: async (id) => (await api.post(`/google-profile-onboarding/${id}/verification/complete`)).data };
export const checklistApi = { list: async (signal) => (await api.get('/checklist', { signal })).data, update: async (id, input) => (await api.patch(`/checklist/${id}`, input)).data };
export const restaurantRetailApi = { menus: async (locationId, signal) => (await api.get('/restaurant-retail/menus', { params: { locationId }, signal })).data, createMenu: async (input) => (await api.post('/restaurant-retail/menus', input)).data, updateMenu: async (id, input) => (await api.patch(`/restaurant-retail/menus/${id}`, input)).data, retail: async (locationId, signal) => (await api.get('/restaurant-retail/retail', { params: { locationId }, signal })).data, updateRetail: async (input) => (await api.patch('/restaurant-retail/retail', input)).data };

export async function countGoogleLocations(params, signal) {
  const locations = new Set();
  const cursors = new Set();
  let pageToken;
  do {
    const page = await googleApi.locations({ ...params, pageSize: 100, pageToken }, signal);
    for (const { id } of page.locations) locations.add(id);
    pageToken = page.nextPageToken;
    if (pageToken && cursors.has(pageToken)) throw new Error('Google returned a repeated page token.');
    cursors.add(pageToken);
  } while (pageToken);
  return { count: locations.size };
}
