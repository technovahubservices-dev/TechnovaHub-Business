import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpAuth } from '../middleware/mcpAuthMiddleware.js';

function response() {
  return { headers: {}, set(key, value) { this.headers[key] = value; return this; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}

test('MCP authentication rejects missing tokens without calling the downstream handler', async () => {
  const middleware = createMcpAuth({ authenticateAccessToken: async () => { throw new Error('must not run'); } });
  const res = response(); let called = false;
  await middleware({ get: () => undefined }, res, () => { called = true; });
  assert.equal(res.code, 401);
  assert.equal(called, false);
});

test('MCP authentication revalidates the opaque token and attaches the verified identity', async () => {
  const identity = { user: { _id: 'user-a' }, workspaceId: 'workspace-a', role: 'business_owner' };
  const middleware = createMcpAuth({ authenticateAccessToken: async (token, scope) => { assert.equal(token, 'opaque-token'); assert.equal(scope, 'gmbot:media.upload'); return identity; } });
  const req = { get: () => 'Bearer opaque-token' }; const res = response(); let called = false;
  await middleware(req, res, () => { called = true; });
  assert.equal(called, true);
  assert.equal(req.mcp, identity);
  assert.equal(req.user, identity.user);
});
