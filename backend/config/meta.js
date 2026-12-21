const callbackPath = '/api/instagram/oauth/callback';
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

function readUrl(value, name) {
  const url = URL.canParse(value) ? new URL(value) : null;
  const secure = url?.protocol === 'https:';
  const local = url?.protocol === 'http:' && loopbackHosts.has(url.hostname);
  if ((!secure && !local) || url.username || url.password || url.hash || url.search) {
    throw new Error(`${name} must use HTTPS or HTTP on a loopback host, without credentials, query parameters or fragments.`);
  }
  return url;
}

function readBoolean(value, name) {
  if (value === undefined || value === '') return false;
  if (['true', '1', 'yes'].includes(String(value).trim().toLowerCase())) return true;
  if (['false', '0', 'no'].includes(String(value).trim().toLowerCase())) return false;
  throw new Error(`${name} must be true or false.`);
}

function readVersion(value) {
  const version = String(value ?? '').trim().replace(/^v/i, '');
  if (!/^\d+\.\d+$/.test(version)) {
    throw new Error('META_GRAPH_API_VERSION must be a version such as v27.0; it is not hardcoded by the application.');
  }
  return `v${version}`;
}

function encryptionKey(value, name) {
  const key = String(value ?? '').trim();
  const decoded = Buffer.from(key, 'base64');
  if (!key || decoded.length !== 32 || decoded.toString('base64') !== key) {
    throw new Error(`${name} must be a base64-encoded 32-byte key.`);
  }
  return decoded;
}

export function readMetaConfig(env = process.env) {
  const appId = env.META_APP_ID?.trim() ?? '';
  const appSecret = env.META_APP_SECRET?.trim() ?? '';
  const graphApiVersion = env.META_GRAPH_API_VERSION?.trim() ?? '';
  const configId = env.META_INSTAGRAM_CONFIG_ID?.trim() ?? '';
  const enabled = readBoolean(env.META_INSTAGRAM_ENABLED, 'META_INSTAGRAM_ENABLED');
  const accessToken = env.META_INSTAGRAM_ACCESS_TOKEN?.trim() ?? '';
  const configuredRedirectUri = env.META_INSTAGRAM_REDIRECT_URI?.trim() ?? '';
  const fallbackOrigin = env.RENDER_EXTERNAL_URL?.trim() || (env.NODE_ENV === 'production' ? '' : 'http://localhost:5000');
  const redirectUri = configuredRedirectUri || (fallbackOrigin ? `${fallbackOrigin.replace(/\/$/, '')}${callbackPath}` : '');
  const frontendUrl = env.FRONTEND_URL?.trim() ?? '';
  const keyValue = env.META_TOKEN_ENCRYPTION_KEY?.trim() || env.GOOGLE_TOKEN_ENCRYPTION_KEY?.trim() || '';
  const anyConfigured = [appId, appSecret, graphApiVersion, configId, accessToken, redirectUri].some(Boolean) || enabled;

  if (!anyConfigured) return null;
  if (!enabled) return { enabled: false };
  if (!appId || !appSecret || !graphApiVersion || !configId || !redirectUri || !frontendUrl) {
    throw new Error('Enabled Instagram Unified Login requires META_APP_ID, META_APP_SECRET, META_GRAPH_API_VERSION, META_INSTAGRAM_CONFIG_ID, META_INSTAGRAM_REDIRECT_URI, and FRONTEND_URL.');
  }

  const redirect = readUrl(redirectUri, 'META_INSTAGRAM_REDIRECT_URI');
  if (redirect.pathname !== callbackPath || redirect.href !== `${redirect.origin}${callbackPath}`) {
    throw new Error(`META_INSTAGRAM_REDIRECT_URI must use ${callbackPath} with no query or fragment.`);
  }
  const frontend = readUrl(frontendUrl, 'FRONTEND_URL');
  const developmentAccessToken = env.NODE_ENV !== 'production'
    && readBoolean(env.META_INSTAGRAM_USE_STATIC_TOKEN, 'META_INSTAGRAM_USE_STATIC_TOKEN')
    ? accessToken
    : '';

  return {
    enabled: true,
    appId,
    appSecret,
    graphApiVersion: readVersion(graphApiVersion),
    configId,
    redirectUri: redirect.href,
    frontendUrl: frontend.href,
    encryptionKey: encryptionKey(keyValue, 'META_TOKEN_ENCRYPTION_KEY or GOOGLE_TOKEN_ENCRYPTION_KEY'),
    // This is deliberately only available for explicit non-production tests.
    developmentAccessToken,
    secureCookie: redirect.protocol === 'https:',
  };
}

export const META_INSTAGRAM_CALLBACK_PATH = callbackPath;
