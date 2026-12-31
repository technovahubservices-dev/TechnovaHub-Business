const safeText = (value, fallback = '') => String(value ?? fallback)
  .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
  .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
  .slice(0, 240);

export class InstagramGraphError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'InstagramGraphError';
    Object.assign(this, details);
    this.code = this.code || 'instagram_provider_error';
    this.safeMessage = safeText(message, 'Instagram provider request failed.');
  }
}

const providerError = (body, response, fallback) => {
  const error = body?.error && typeof body.error === 'object' ? body.error : body;
  const code = error?.code ?? error?.error_subcode ?? 'provider_error';
  const subcode = error?.error_subcode;
  const type = error?.type;
  const fbtraceId = error?.fbtrace_id;
  const status = Number(response?.status);
  const rateLimited = status === 429 || [4, 17, 32, 613].includes(Number(code));
  const authRequired = status === 401 || Number(code) === 190;
  return new InstagramGraphError(safeText(error?.message || fallback), {
    code: 'instagram_provider_error',
    status: Number.isInteger(status) ? status : 502,
    providerCode: safeText(code),
    ...(subcode !== undefined ? { providerSubcode: safeText(subcode) } : {}),
    ...(type ? { providerType: safeText(type) } : {}),
    ...(fbtraceId ? { fbtraceId: safeText(fbtraceId) } : {}),
    httpStatus: Number.isInteger(status) ? status : undefined,
    retryable: rateLimited || status >= 500,
    rateLimited,
    authRequired,
  });
};

function versionPath(version) {
  const value = String(version || '').trim().replace(/^v/i, '');
  if (!/^\d+\.\d+$/.test(value)) throw new Error('A validated Meta Graph API version is required.');
  return `v${value}`;
}

function segment(value, name) {
  const text = String(value ?? '').trim();
  if (!text || /[/?#]/.test(text)) throw new Error(`${name} is invalid.`);
  return encodeURIComponent(text);
}

export function createInstagramGraphService({ config, fetchImpl = globalThis.fetch, timeoutMs = 20_000, logger = console } = {}) {
  if (!config?.enabled) throw new Error('Instagram Unified Login is not configured.');
  if (typeof fetchImpl !== 'function') throw new Error('Fetch is required for Meta Graph API access.');
  const base = `https://graph.facebook.com/${versionPath(config.graphApiVersion)}`;

  async function request({ method = 'GET', path, token, query = {}, body, signal, operation = 'graph_request' }) {
    const url = new URL(`${base}/${String(path || '').replace(/^\/+/, '')}`);
    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abort = () => controller.abort();
    signal?.addEventListener?.('abort', abort, { once: true });
    const encodedBody = body
      ? new URLSearchParams(Object.entries(body).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => [key, String(value)])).toString()
      : undefined;
    try {
      const response = await fetchImpl(url, {
        method,
        headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
        ...(encodedBody ? { body: encodedBody } : {}),
        signal: controller.signal,
      });
      const raw = await response.text();
      let data = null;
      try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
      if (!response.ok) {
        const error = providerError(data, response, 'Instagram provider rejected the request.');
        logger.warn?.('Instagram Graph request failed', { operation, endpoint: `${url.origin}${url.pathname}`, httpStatus: error.httpStatus, providerCode: error.providerCode, providerSubcode: error.providerSubcode, providerType: error.providerType, fbtraceId: error.fbtraceId, providerMessage: error.safeMessage });
        throw error;
      }
      if (!data || typeof data !== 'object') throw new InstagramGraphError('Instagram provider returned an invalid response.', { status: 502, code: 'provider_invalid_response' });
      logger.info?.('Instagram Graph response', { operation, endpoint: `${url.origin}${url.pathname}`, httpStatus: response.status, responseFields: Object.keys(data).slice(0, 20), dataItemCount: Array.isArray(data.data) ? data.data.length : undefined, totalCount: Number.isFinite(Number(data.summary?.total_count)) ? Number(data.summary.total_count) : undefined });
      return data;
    } catch (error) {
      if (error instanceof InstagramGraphError) throw error;
      if (error?.name === 'AbortError') throw new InstagramGraphError('Instagram provider request timed out.', { status: 504, code: 'provider_timeout', retryable: true });
      throw new InstagramGraphError('Unable to reach the Instagram provider.', { status: 502, code: 'provider_unreachable', retryable: true });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', abort);
    }
  }

  async function getMe(token) {
    // Normal Facebook Login for Business user tokens may read the user ID but
    // cannot read client_business_id. Business Portfolio discovery uses the
    // supported /me/businesses and owned_instagram_assets edges instead.
    return request({ path: 'me', token, query: { fields: 'id' }, operation: 'get_me' });
  }

  async function debugToken(token) {
    if (!config.appId || !config.appSecret) throw new InstagramGraphError('Instagram token diagnostics are not configured.', { status: 503, code: 'instagram_token_debug_not_configured' });
    const url = new URL(`${base}/debug_token`);
    url.searchParams.set('input_token', token);
    url.searchParams.set('access_token', `${config.appId}|${config.appSecret}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
      const raw = await response.text();
      let data = null;
      try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
      if (!response.ok || !data?.data || typeof data.data !== 'object') {
        throw providerError(data, response, 'Meta rejected the Instagram token diagnostic request.');
      }
      return data.data;
    } catch (error) {
      if (error instanceof InstagramGraphError) throw error;
      if (error?.name === 'AbortError') throw new InstagramGraphError('Instagram token diagnostics timed out.', { status: 504, code: 'provider_timeout', retryable: true });
      throw new InstagramGraphError('Unable to reach Meta token diagnostics.', { status: 502, code: 'provider_unreachable', retryable: true });
    } finally {
      clearTimeout(timer);
    }
  }

  async function listAssignedAccounts(token) {
    const accounts = [];
    let after;
    for (let page = 0; page < 10; page += 1) {
      const data = await request({ path: 'me/assigned_instagram_accounts', token, query: { after }, operation: 'list_assigned_instagram_accounts' });
      if (Array.isArray(data.data)) accounts.push(...data.data);
      after = data.paging?.cursors?.after;
      if (!after || !Array.isArray(data.data) || data.data.length === 0) break;
    }
    return accounts.filter((account) => account?.id).map((account) => ({
      id: String(account.id),
      username: typeof account.username === 'string' ? account.username : '',
      accountType: 'UNKNOWN',
    }));
  }

  async function listBusinesses(token) {
    const businesses = [];
    let after;
    for (let page = 0; page < 10; page += 1) {
      const data = await request({ path: 'me/businesses', token, query: { after }, operation: 'list_business_portfolios' });
      if (Array.isArray(data.data)) businesses.push(...data.data);
      after = data.paging?.cursors?.after;
      if (!after || !Array.isArray(data.data) || data.data.length === 0) break;
    }
    return businesses.filter((business) => business?.id).map((business) => ({ id: String(business.id) }));
  }

  async function listBusinessInstagramAccounts(token, businessId) {
    const accounts = [];
    let after;
    for (let page = 0; page < 10; page += 1) {
      // Business Portfolio accounts are InstagramBusinessAsset objects. The
      // old /instagram_accounts edge is an IGUser edge and is not the
      // Business Portfolio asset-discovery contract used by Unified Login.
      // The asset ID is not the publishable IG user ID, so prefer ig_user_id.
      const data = await request({ path: `${segment(businessId, 'Business portfolio ID')}/owned_instagram_assets`, token, query: { after }, operation: 'list_business_owned_instagram_assets' });
      if (Array.isArray(data.data)) accounts.push(...data.data);
      after = data.paging?.cursors?.after;
      if (!after || !Array.isArray(data.data) || data.data.length === 0) break;
    }
    return accounts.map((account) => ({
      // The Business Portfolio asset ID is not the Instagram user ID used by
      // the publishing API. Never fall back to the asset ID here.
      id: account?.ig_user_id,
      username: account?.ig_username || account?.username,
      accountType: 'UNKNOWN',
    })).filter((account) => account.id).map((account) => ({ ...account, id: String(account.id), username: typeof account.username === 'string' ? account.username : '' }));
  }

  async function listUserPages(token) {
    const pages = [];
    let after;
    for (let page = 0; page < 10; page += 1) {
      const data = await request({
        path: 'me/accounts',
        token,
        query: { fields: 'id,name,tasks,instagram_business_account,connected_instagram_account,connected_page_backed_instagram_account', after },
        operation: 'list_user_pages_for_instagram_diagnostic',
      });
      if (Array.isArray(data.data)) pages.push(...data.data);
      after = data.paging?.cursors?.after;
      if (!after || !Array.isArray(data.data) || data.data.length === 0) break;
    }
    return pages.filter((page) => page?.id).map((page) => ({
      id: String(page.id),
      name: typeof page.name === 'string' ? page.name : '',
      tasks: Array.isArray(page.tasks) ? page.tasks.map((task) => String(task)).filter(Boolean).slice(0, 50) : null,
      instagramAccountIds: [page.instagram_business_account?.id, page.connected_instagram_account?.id, page.connected_page_backed_instagram_account?.id]
        .filter(Boolean).map(String),
    }));
  }

  async function listBusinessPages(token, businessId) {
    const pages = [];
    let after;
    for (let page = 0; page < 10; page += 1) {
      const data = await request({
        path: `${segment(businessId, 'Business portfolio ID')}/owned_pages`,
        token,
        query: { fields: 'id,name,tasks,instagram_business_account,connected_instagram_account,connected_page_backed_instagram_account', after },
        operation: 'list_business_owned_pages_for_instagram_diagnostic',
      });
      if (Array.isArray(data.data)) pages.push(...data.data);
      after = data.paging?.cursors?.after;
      if (!after || !Array.isArray(data.data) || data.data.length === 0) break;
    }
    return pages.filter((page) => page?.id).map((page) => ({
      id: String(page.id),
      name: typeof page.name === 'string' ? page.name : '',
      tasks: Array.isArray(page.tasks) ? page.tasks.map((task) => String(task)).filter(Boolean).slice(0, 50) : null,
      instagramAccountIds: [page.instagram_business_account?.id, page.connected_instagram_account?.id, page.connected_page_backed_instagram_account?.id]
        .filter(Boolean).map(String),
    }));
  }

  async function getAccount(token, accountId) {
    // Keep verification limited to fields supported by the Unified Login
    // IGUser response. Account type is not required to publish and is not
    // available from this endpoint in the current Graph API.
    const data = await request({ path: segment(accountId, 'Instagram account ID'), token, query: { fields: 'id,username' }, operation: 'get_instagram_account' });
    if (!data.id) throw new InstagramGraphError('Instagram did not return an account ID.', { status: 502, code: 'account_invalid_response' });
    return { id: String(data.id), username: typeof data.username === 'string' ? data.username : '', accountType: 'UNKNOWN' };
  }

  async function createMediaContainer(token, accountId, { imageUrl, caption }) {
    const data = await request({ method: 'POST', path: `${segment(accountId, 'Instagram account ID')}/media`, token, body: { image_url: imageUrl, ...(caption ? { caption } : {}) }, operation: 'create_media_container' });
    if (!data.id) throw new InstagramGraphError('Instagram did not return a media container ID.', { status: 502, code: 'container_invalid_response' });
    return { id: String(data.id) };
  }

  async function containerStatus(token, containerId) {
    const data = await request({ path: segment(containerId, 'Media container ID'), token, query: { fields: 'status_code' }, operation: 'get_container_status' });
    return typeof data.status_code === 'string' ? data.status_code : '';
  }

  async function publishContainer(token, accountId, containerId) {
    const data = await request({ method: 'POST', path: `${segment(accountId, 'Instagram account ID')}/media_publish`, token, body: { creation_id: containerId }, operation: 'publish_media_container' });
    if (!data.id) throw new InstagramGraphError('Instagram did not return a published media ID.', { status: 502, code: 'publication_invalid_response' });
    return { id: String(data.id) };
  }

  async function publishingLimit(token, accountId) {
    return request({ path: `${segment(accountId, 'Instagram account ID')}/content_publishing_limit`, token, operation: 'get_content_publishing_limit' });
  }

  async function revoke(token) {
    return request({ method: 'DELETE', path: 'me/permissions', token });
  }

  return { request, getMe, debugToken, listAssignedAccounts, listBusinesses, listBusinessInstagramAccounts, listUserPages, listBusinessPages, getAccount, createMediaContainer, containerStatus, publishContainer, publishingLimit, revoke, baseUrl: base };
}
