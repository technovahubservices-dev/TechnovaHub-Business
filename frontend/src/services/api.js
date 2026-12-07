import axios from 'axios';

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

export const api = axios.create({
  baseURL: apiOrigin ? `${apiOrigin}/api` : '/api',
  timeout: 15_000,
});

api.interceptors.request.use((config) => {
  if (token && !config.publicRequest) {
    config.headers.set('Authorization', `Bearer ${token}`);
    config.sessionToken = token;
  }
  return config;
});

api.interceptors.response.use(undefined, (error) => {
  if (error.response?.status === 401) expireSession(error.config?.sessionToken);
  return Promise.reject(error);
});

export function apiMessage(error, fallback) {
  if (!error.response) return error.code === 'ECONNABORTED'
    ? 'The API took too long to respond. Please try again.'
    : 'Unable to reach the API. Check your connection and try again.';
  return typeof error.response.data?.error === 'string' ? error.response.data.error : fallback;
}

export const authApi = {
  login: async (input) => (await api.post('/auth/login', input, { publicRequest: true })).data,
  register: async (input) => (await api.post('/auth/register', input, { publicRequest: true })).data,
  me: async (signal) => (await api.get('/auth/me', { signal })).data.user,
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
  connect: async () => (await api.get('/google/connect', { withCredentials: true })).data.authorizationUrl,
  disconnect: async () => api.delete('/google/disconnect', { withCredentials: true }),
  connections: async (signal) => (await api.get('/google/connections', { signal })).data,
  accounts: async (params, signal) => (await api.get('/google/accounts', { params, signal, timeout: 30_000 })).data,
  locations: async (params, signal) => (await api.get('/google/locations', { params, signal, timeout: 30_000 })).data,
  location: async (target, connectionId, signal) => (await api.get(`/google/businesses/${target.business.id}/accounts/${target.account.id}/locations/${target.location.id}`, { params: { connectionId }, signal })).data,
};
export const googlePostAutomationApi = {
  drafts: async (params = {}, signal) => (await api.get('/google-post-generation/drafts', { params, signal })).data,
  getDraft: async (id, params = {}) => (await api.get(`/google-post-generation/drafts/${id}`, { params })).data,
  updateDraft: async (id, input) => (await api.patch(`/google-post-generation/drafts/${id}`, input)).data,
  operations: async (params = {}, signal) => (await api.get('/google-post-scheduling/operations', { params, signal })).data,
  settings: async (params = {}, signal) => (await api.get('/google-post-automation/settings', { params, signal })).data,
  updateSettings: async (input) => (await api.patch('/google-post-automation/settings', input)).data,
  consentSettings: async (input) => (await api.post('/google-post-automation/settings/consent', input)).data,
  revokeSettings: async (input) => (await api.post('/google-post-automation/settings/revoke', input)).data,
  generateWeekly: async (input) => (await api.post('/google-post-generation/weekly', input)).data,
  generateTest: async (input) => (await api.post('/google-post-generation/generate-test', input)).data,
  schedule: async (draftId, input) => (await api.post(`/google-post-scheduling/drafts/${draftId}/schedule`, input)).data,
  cancel: async (operationId, input) => (await api.post(`/google-post-scheduling/operations/${operationId}/cancel`, input)).data,
  reschedule: async (operationId, input) => (await api.post(`/google-post-scheduling/operations/${operationId}/reschedule`, input)).data,
  oneTimeSchedules: async (params = {}) => (await api.get('/google-post-one-time-schedules', { params })).data,
  createOneTimeSchedule: async (input) => (await api.post('/google-post-one-time-schedules', input)).data,
  cancelOneTimeSchedule: async (id, input) => (await api.post(`/google-post-one-time-schedules/${id}/cancel`, input)).data,
  rescheduleOneTimeSchedule: async (id, input) => (await api.post(`/google-post-one-time-schedules/${id}/reschedule`, input)).data,
};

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
