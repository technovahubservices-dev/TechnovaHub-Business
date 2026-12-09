import { google } from 'googleapis';

const requestOptions = { timeout: 7_000, retry: false };
const MAX_ERROR_CAUSE_DEPTH = 4;
const safeDetails = (details) => (Array.isArray(details) ? details.slice(0, 8).map((detail) => ({
  type: typeof detail?.['@type'] === 'string' ? detail['@type'].slice(0, 160) : undefined,
  reason: typeof detail?.reason === 'string' ? detail.reason.slice(0, 160) : undefined,
  domain: typeof detail?.domain === 'string' ? detail.domain.slice(0, 160) : undefined,
  fieldPaths: Array.isArray(detail?.fieldViolations) ? detail.fieldViolations.slice(0, 8).map((item) => typeof item?.field === 'string' ? item.field.slice(0, 160) : null).filter(Boolean) : undefined,
  metadataKeys: detail?.metadata && typeof detail.metadata === 'object' ? Object.keys(detail.metadata).slice(0, 16).sort() : undefined,
})).filter((detail) => detail.type || detail.reason || detail.domain || detail.fieldPaths?.length || detail.metadataKeys?.length) : []);
const errorChain = (error) => {
  const chain = []; const seen = new Set(); let current = error; let depth = 0;
  while (current && typeof current === 'object' && depth <= MAX_ERROR_CAUSE_DEPTH && !seen.has(current)) {
    seen.add(current); chain.push(current); current = current.cause; depth += 1;
  }
  return chain;
};
const errorPayloads = (error) => errorChain(error).flatMap((item) => [item?.response?.data?.error, item?.response?.data]).filter((item) => item && typeof item === 'object');
const genericMessage = (status, code) => {
  if (status === 401 || code === 'UNAUTHENTICATED') return 'Google authentication failed.';
  if (status === 403 || code === 'PERMISSION_DENIED') return 'Google access was denied.';
  if (status === 429 || code === 'RESOURCE_EXHAUSTED') return 'Google request quota was exceeded.';
  if (status >= 500 && status <= 599 || code === 'INTERNAL' || code === 'UNAVAILABLE') return 'Google returned a temporary internal error.';
  if (status >= 400 && status <= 499 || code === 'INVALID_ARGUMENT') return 'Google rejected the matching request.';
  return 'Google Business Profile request failed.';
};
const normalizeCode = (value) => {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'provider_error';
};
const sanitizeEndpoint = (value) => {
  if (typeof value !== 'string') return undefined;
  const withoutQuery = value.replace(/[?#].*$/, '').slice(0, 240);
  return withoutQuery.replace(/\/(accounts|locations)\/[^/]+/gi, '/$1/[redacted]');
};
const safeHeaders = (headers) => {
  if (!headers || typeof headers !== 'object') return {};
  const allowed = new Set(['x-request-id', 'x-goog-request-id', 'x-google-gfe-request-trace', 'retry-after', 'date', 'content-type']);
  return Object.fromEntries(Object.entries(headers).filter(([key]) => allowed.has(String(key).toLowerCase())).map(([key, value]) => [String(key).toLowerCase(), String(value).replace(/bearer\s+[^\s]+/ig, 'Bearer [redacted]').slice(0, 240)]));
};
export const normalizeProviderError = (error) => {
  const chain = errorChain(error); const payloads = errorPayloads(error);
  const cause = error?.cause;
  const httpStatus = Number(chain.map((item) => item?.response?.status ?? item?.response?.statusCode ?? item?.status).find((value) => Number.isInteger(Number(value))) || 0) || null;
  const googleCode = normalizeCode(payloads.flatMap((item) => [item.status, item.reason, item.code]).find((value) => typeof value === 'string') || chain.find((item) => typeof item?.code === 'string')?.code);
  const details = payloads.flatMap((item) => Array.isArray(item.details) ? item.details : []).find((item) => item) ? safeDetails(payloads.flatMap((item) => Array.isArray(item.details) ? item.details : [])) : [];
  const endpoint = chain.map((item) => item?.config?.url || item?.response?.config?.url || item?.request?.res?.responseUrl).find((value) => typeof value === 'string');
  const headers = safeHeaders(chain.map((item) => item?.response?.headers).find((value) => value && typeof value === 'object'));
  return {
    status: httpStatus,
    code: googleCode || 'provider_error',
    message: genericMessage(httpStatus, googleCode),
    endpoint: sanitizeEndpoint(endpoint),
    details,
    headers,
    cause: cause ? { name: ['Error', 'GaxiosError', 'TypeError', 'TimeoutError'].includes(cause.name) ? cause.name : 'Error' } : null,
  };
};
const providerDiagnostics = (error) => {
  const diagnostics = normalizeProviderError(error);
  return {
    httpStatus: diagnostics.status,
    googleCode: diagnostics.code,
    googleMessage: diagnostics.message,
    googleDetails: diagnostics.details,
    providerCause: diagnostics.cause,
  };
};
const transientServerError = (error) => { const status = normalizeProviderError(error).status; return Number.isInteger(status) && status >= 500 && status <= 599; };
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const notify = (callback, payload) => { try { callback?.(payload); } catch { /* diagnostics must never affect matching */ } };
export async function withTransientRetries(operation, { maxRetries = 2, sleep = wait, onAttempt, onRetry, onFinalFailure } = {}) {
  const maxAttempts = maxRetries + 1;
  let attempt = 0;
  while (true) {
    const attemptNumber = attempt + 1;
    const startedAt = Date.now();
    try {
      const result = await operation();
      notify(onAttempt, { attempt: attemptNumber, maxAttempts, httpStatus: 200, googleCode: null, elapsedMs: Date.now() - startedAt, retryDecision: 'success' });
      return result;
    } catch (error) {
      const diagnostics = providerDiagnostics(error);
      const { httpStatus, googleCode } = diagnostics;
      const canRetry = transientServerError(error) && attempt < maxRetries;
      const retryDecision = canRetry ? 'retry' : (transientServerError(error) ? 'final_failure' : 'no_retry');
      notify(onAttempt, { attempt: attemptNumber, maxAttempts, ...diagnostics, elapsedMs: Date.now() - startedAt, retryDecision });
      if (!canRetry) {
        notify(onFinalFailure, { attempt: attemptNumber, maxAttempts, ...diagnostics });
        throw error;
      }
      const delayMs = Math.min(1_000, 100 * (2 ** attempt));
      notify(onRetry, { attempt: attemptNumber, nextAttempt: attemptNumber + 1, maxAttempts, ...diagnostics, delayMs });
      await sleep(delayMs);
      attempt += 1;
    }
  }
}

export function authorization(accessToken) {
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: accessToken });
  return auth;
}

export const googleBusinessProfileClient = {
  async accounts(accessToken, pagination) {
    const api = google.mybusinessaccountmanagement({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.accounts.list({
      ...pagination,
      fields: 'accounts(name,accountName),nextPageToken',
    }, requestOptions);
    return data;
  },

  async locations(accessToken, pagination, accountId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.accounts.locations.list({
      ...pagination,
      parent: accountId ? `accounts/${accountId}` : 'accounts/-',
      readMask: 'name,title,storefrontAddress',
      fields: 'locations(name,title,storefrontAddress),nextPageToken',
    }, requestOptions);
    return data;
  },

  async categories(accessToken, params = {}) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { maxPages = 20, ...query } = params || {};
    const categories = [];
    const seenPages = new Set();
    let pageToken;
    let last = {};
    for (let page = 0; page < maxPages; page += 1) {
      const request = { pageSize: 100, view: 'FULL', ...query };
      if (pageToken) request.pageToken = pageToken;
      const { data } = await api.categories.list(request, requestOptions);
      last = data || {};
      for (const category of Array.isArray(last.categories) ? last.categories : []) {
        const id = category?.name || category?.categoryId || category?.id;
        if (!id || !categories.some((item) => (item?.name || item?.categoryId || item?.id) === id)) categories.push(category);
      }
      const next = last.nextPageToken;
      if (!next || seenPages.has(next)) break;
      seenPages.add(next);
      pageToken = next;
    }
    return { ...last, categories, nextPageToken: null };
  },

  async searchGoogleLocations(accessToken, requestBody, options = {}) {
    // The current Business Information API exposes matching on the stable v1
    // surface. The request body must contain exactly one search union member
    // (`location` or `query`) and may include pageSize (maximum 10).
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    return withTransientRetries(async () => (await api.googleLocations.search({ requestBody }, requestOptions)).data, options);
  },

  async searchGoogleLocationsDiagnostic(accessToken, requestBody) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const startedAt = Date.now();
    try {
      const response = await api.googleLocations.search({ requestBody }, requestOptions);
      return { ok: true, status: Number(response.status) || 200, headers: safeHeaders(response.headers), data: response.data, durationMs: Date.now() - startedAt };
    } catch (error) {
      const details = normalizeProviderError(error);
      return { ok: false, status: details.status, headers: details.headers, error: { code: details.code, message: details.message, details: details.details }, durationMs: Date.now() - startedAt };
    }
  },

  async createLocation(accessToken, accountResource, location, { validateOnly = false, requestId } = {}) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.accounts.locations.create({ parent: accountResource, validateOnly, requestId, requestBody: location }, requestOptions);
    return data;
  },

  async voiceOfMerchantState(accessToken, locationResource) {
    const api = google.mybusinessverifications({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.getVoiceOfMerchantState({ name: locationResource }, requestOptions);
    return data;
  },

  async verificationOptions(accessToken, locationResource, languageCode = 'en') {
    const api = google.mybusinessverifications({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.fetchVerificationOptions({ location: locationResource, requestBody: { languageCode } }, requestOptions);
    return data;
  },

  async verifyLocation(accessToken, locationResource, method) {
    const api = google.mybusinessverifications({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.verify({ name: locationResource, requestBody: { method } }, requestOptions);
    return data;
  },

  async verifications(accessToken, locationResource) {
    const api = google.mybusinessverifications({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.verifications.list({ parent: locationResource }, requestOptions);
    return data;
  },

  async completeVerification(accessToken, verificationResource) {
    const api = google.mybusinessverifications({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.verifications.complete({ name: verificationResource, requestBody: {} }, requestOptions);
    return data;
  },

  async location(accessToken, locationId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.get({
      name: `locations/${String(locationId).replace(/^locations\//, '')}`,
      readMask: 'title,categories,storefrontAddress,serviceArea,profile.description,serviceItems,websiteUri,phoneNumbers',
    }, requestOptions);
    return data;
  },

  async serviceItems(accessToken, locationId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.get({
      name: `locations/${String(locationId).replace(/^locations\//, '')}`,
      readMask: 'serviceItems,metadata,categories',
    }, requestOptions);
    return data;
  },

  async updateServiceItems(accessToken, locationId, serviceItems) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.patch({
      name: `locations/${String(locationId).replace(/^locations\//, '')}`,
      updateMask: 'serviceItems',
      requestBody: { serviceItems },
    }, requestOptions);
    return data;
  },

  async attributeMetadata(accessToken, locationId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.attributes.list({
      parent: `locations/${String(locationId).replace(/^locations\//, '')}`,
      pageSize: 200,
    }, requestOptions);
    return data;
  },

  async getAttributes(accessToken, locationId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.getAttributes({
      name: `locations/${String(locationId).replace(/^locations\//, '')}/attributes`,
    }, requestOptions);
    return data;
  },

  async updateAttributes(accessToken, locationId, attributes, attributeMask) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.updateAttributes({
      name: `locations/${String(locationId).replace(/^locations\//, '')}/attributes`,
      attributeMask: attributeMask.join(','),
      requestBody: { name: `locations/${String(locationId).replace(/^locations\//, '')}/attributes`, attributes },
    }, requestOptions);
    return data;
  },

  async googleUpdatedAttributes(accessToken, locationId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.attributes.getGoogleUpdated({
      name: `locations/${String(locationId).replace(/^locations\//, '')}/attributes`,
    }, requestOptions);
    return data;
  },

  async updateLocation(accessToken, locationId, profile, updateMask) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    try {
      const { data } = await api.locations.patch({
        name: `locations/${String(locationId).replace(/^locations\//, '')}`,
        updateMask: updateMask.join(','),
        requestBody: profile,
      }, requestOptions);
      return { data };
    } catch (error) {
      return { providerError: error };
    }
  },
};
