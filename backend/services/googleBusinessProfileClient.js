import { google } from 'googleapis';

const requestOptions = { timeout: 7_000, retry: false };
const transientServerError = (error) => {
  const status = Number(error?.response?.status);
  return Number.isInteger(status) && status >= 500 && status <= 599;
};
const providerStatus = (error) => Number(error?.response?.status) || null;
const providerCode = (error) => {
  const body = error?.response?.data?.error || error?.response?.data;
  return body?.status || body?.reason || body?.code || error?.code || null;
};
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
      const httpStatus = providerStatus(error);
      const googleCode = providerCode(error);
      const canRetry = transientServerError(error) && attempt < maxRetries;
      const retryDecision = canRetry ? 'retry' : (transientServerError(error) ? 'final_failure' : 'no_retry');
      notify(onAttempt, { attempt: attemptNumber, maxAttempts, httpStatus, googleCode, elapsedMs: Date.now() - startedAt, retryDecision });
      if (!canRetry) {
        notify(onFinalFailure, { attempt: attemptNumber, maxAttempts, httpStatus, googleCode });
        throw error;
      }
      const delayMs = Math.min(1_000, 100 * (2 ** attempt));
      notify(onRetry, { attempt: attemptNumber, nextAttempt: attemptNumber + 1, maxAttempts, httpStatus, googleCode, delayMs });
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
