import { createHash, randomBytes } from 'node:crypto';
import InstagramOAuthState from '../models/InstagramOAuthState.js';

export const INSTAGRAM_STATE_TTL_MS = 10 * 60_000;
const stateValue = () => randomBytes(32).toString('base64url');
const hash = (value) => createHash('sha256').update(String(value)).digest('base64url');
const safeMessage = (value) => String(value ?? 'Meta authorization failed.')
  .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
  .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
  .slice(0, 240);

export function createInstagramAuthorizationUrl(config, state) {
  const url = new URL('https://www.facebook.com/dialog/oauth');
  url.searchParams.set('client_id', config.appId);
  url.searchParams.set('config_id', config.configId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', state);
  return url.href;
}

export function createInstagramOAuthService({ config, stateModel = InstagramOAuthState, fetchImpl = globalThis.fetch } = {}) {
  if (!config?.enabled) throw new Error('Instagram Unified Login is not configured.');
  if (typeof fetchImpl !== 'function') throw new Error('Fetch is required for Meta OAuth.');

  async function start({ userId, workspaceId }) {
    const state = stateValue();
    const browser = stateValue();
    await stateModel.create({
      stateHash: hash(state),
      browserHash: hash(browser),
      workspace: workspaceId,
      initiatedBy: userId,
      redirectUri: config.redirectUri,
      expiresAt: new Date(Date.now() + INSTAGRAM_STATE_TTL_MS),
    });
    return { authorizationUrl: createInstagramAuthorizationUrl(config, state), browser };
  }

  async function claim({ state, browser }) {
    if (!state || !browser) return null;
    return stateModel.findOneAndUpdate({ stateHash: hash(state), browserHash: hash(browser), consumedAt: { $exists: false }, expiresAt: { $gt: new Date() } }, { $set: { consumedAt: new Date() } }, { new: true }).lean();
  }

  async function exchangeCode(code) {
    if (!code || typeof code !== 'string') throw Object.assign(new Error('Authorization code is missing.'), { code: 'missing_code', status: 400 });
    const url = new URL(`https://graph.facebook.com/${config.graphApiVersion}/oauth/access_token`);
    url.searchParams.set('client_id', config.appId);
    url.searchParams.set('client_secret', config.appSecret);
    url.searchParams.set('redirect_uri', config.redirectUri);
    url.searchParams.set('code', code);
    let response;
    try {
      response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
    } catch (error) {
      throw Object.assign(new Error('Unable to reach Meta authorization.'), { code: 'oauth_unreachable', status: 502, retryable: true, cause: error });
    }
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
    if (!response.ok || !data?.access_token) {
      const provider = data?.error?.message || data?.error_description || data?.message;
      throw Object.assign(new Error(safeMessage(provider || 'Meta authorization code exchange failed.')), { code: 'oauth_exchange_failed', status: 502, providerCode: safeMessage(data?.error?.code || 'oauth_exchange_failed') });
    }
    const expiresIn = Number(data.expires_in);
    return { accessToken: String(data.access_token), tokenType: String(data.token_type || 'Bearer'), expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null, raw: data };
  }

  return { start, claim, exchangeCode, hash };
}
