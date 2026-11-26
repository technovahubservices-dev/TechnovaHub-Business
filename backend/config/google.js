const callbackPath = '/api/google/callback';
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

function readUrl(value, name) {
  const url = URL.canParse(value) ? new URL(value) : null;
  const secure = url?.protocol === 'https:';
  const local = url?.protocol === 'http:' && loopbackHosts.has(url.hostname);
  if ((!secure && !local) || url.username || url.password) {
    throw new Error(`${name} must use HTTPS or HTTP on a loopback host.`);
  }
  return url;
}

export function readGoogleConfig(env = process.env) {
  const clientId = env.GOOGLE_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim() ?? '';
  const redirectUri = env.GOOGLE_REDIRECT_URI?.trim() ?? '';
  const key = env.GOOGLE_TOKEN_ENCRYPTION_KEY?.trim() ?? '';
  const frontendUrl = env.FRONTEND_URL?.trim() ?? '';
  if (![clientId, clientSecret, redirectUri, key].some(Boolean)) return null;

  if (![clientId, clientSecret, redirectUri, key, frontendUrl].every(Boolean)) {
    throw new Error('Google OAuth requires GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI, GOOGLE_TOKEN_ENCRYPTION_KEY, and FRONTEND_URL.');
  }

  const redirect = readUrl(redirectUri, 'GOOGLE_REDIRECT_URI');
  if (redirect.pathname !== callbackPath || redirect.href !== `${redirect.origin}${callbackPath}`) {
    throw new Error(`GOOGLE_REDIRECT_URI must use ${callbackPath} with no query or fragment.`);
  }

  const encryptionKey = Buffer.from(key, 'base64');
  if (encryptionKey.length !== 32 || encryptionKey.toString('base64') !== key) {
    throw new Error('GOOGLE_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
  }

  return {
    clientId, clientSecret, redirectUri, encryptionKey,
    frontendUrl: readUrl(frontendUrl, 'FRONTEND_URL').href,
    secureCookie: redirect.protocol === 'https:',
  };
}
