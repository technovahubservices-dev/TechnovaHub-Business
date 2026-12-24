const truthy = new Set(['1', 'true', 'yes', 'on']);

export function readMcpOAuthConfig(env = process.env) {
  const enabled = truthy.has(String(env.MCP_OAUTH_ENABLED ?? 'false').trim().toLowerCase());
  const config = {
    enabled,
    issuer: String(env.MCP_OAUTH_ISSUER ?? '').trim().replace(/\/+$/, ''),
    resourceUri: String(env.MCP_RESOURCE_URI ?? '').trim().replace(/\/+$/, ''),
    cookieSecret: String(env.MCP_OAUTH_COOKIE_SECRET ?? '').trim(),
    tokenHashSecret: String(env.MCP_OAUTH_TOKEN_HASH_SECRET ?? '').trim(),
    accessTokenSeconds: 600,
    refreshTokenSeconds: 30 * 24 * 60 * 60,
    authorizationCodeSeconds: 60,
  };
  if (!enabled) return config;
  if (!config.issuer || !config.resourceUri || config.cookieSecret.length < 32 || config.tokenHashSecret.length < 32) {
    throw new Error('Enabled MCP OAuth requires MCP_OAUTH_ISSUER, MCP_RESOURCE_URI, MCP_OAUTH_COOKIE_SECRET and MCP_OAUTH_TOKEN_HASH_SECRET; secrets must contain at least 32 characters.');
  }
  if (String(env.NODE_ENV || '').trim().toLowerCase() === 'production' && (!/^https:\/\//i.test(config.issuer) || !/^https:\/\//i.test(config.resourceUri))) {
    throw new Error('Production MCP OAuth requires HTTPS MCP_OAUTH_ISSUER and MCP_RESOURCE_URI values.');
  }
  return config;
}
