import test from 'node:test';
import assert from 'node:assert/strict';
import { readMcpOAuthConfig } from '../config/mcpOAuth.js';

test('MCP OAuth is disabled by default and does not require secrets', () => {
  const config = readMcpOAuthConfig({ MCP_OAUTH_ENABLED: 'false' });
  assert.equal(config.enabled, false);
});

test('enabled MCP OAuth requires strong configuration without exposing values', () => {
  assert.throws(() => readMcpOAuthConfig({ MCP_OAUTH_ENABLED: 'true', MCP_OAUTH_ISSUER: 'https://api.example.com', MCP_RESOURCE_URI: 'https://mcp.example.com', MCP_OAUTH_COOKIE_SECRET: 'short', MCP_OAUTH_TOKEN_HASH_SECRET: 'short' }), /Enabled MCP OAuth/);
});

test('production MCP OAuth requires HTTPS metadata origins', () => {
  assert.throws(() => readMcpOAuthConfig({ NODE_ENV: 'production', MCP_OAUTH_ENABLED: 'true', MCP_OAUTH_ISSUER: 'http://api.example.com', MCP_RESOURCE_URI: 'http://mcp.example.com', MCP_OAUTH_COOKIE_SECRET: 'c'.repeat(40), MCP_OAUTH_TOKEN_HASH_SECRET: 't'.repeat(40) }), /HTTPS/);
});
