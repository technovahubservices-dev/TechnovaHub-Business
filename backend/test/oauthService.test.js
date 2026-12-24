import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { createOAuthService, MCP_UPLOAD_SCOPE } from '../services/oauthService.js';

const oid = () => new mongoose.Types.ObjectId();
const query = (value) => ({ lean: async () => value, select() { return this; } });
const has = (row, key, expected) => {
  const value = row[key];
  if (expected && typeof expected === 'object' && '$exists' in expected) return (value !== undefined) === expected.$exists;
  if (expected && typeof expected === 'object' && '$gt' in expected) return value > expected.$gt;
  if (expected && typeof expected === 'object' && '$ne' in expected) return value !== expected.$ne;
  if (Array.isArray(value)) return value.includes(expected);
  return String(value) === String(expected);
};
function matches(row, filter) { return Object.entries(filter).every(([key, expected]) => has(row, key, expected)); }
class Store {
  constructor(rows = []) { this.rows = rows; }
  findOne(filter) { return query(this.rows.find((row) => matches(row, filter)) || null); }
  create(value) { const row = { _id: oid(), ...value }; this.rows.push(row); return Promise.resolve(row); }
  findOneAndUpdate(filter, update) { const row = this.rows.find((item) => matches(item, filter)); if (row && update.$set) Object.assign(row, update.$set); return query(row || null); }
  updateOne(filter, update) { const row = this.rows.find((item) => matches(item, filter)); if (row && update.$set) Object.assign(row, update.$set); return Promise.resolve({ modifiedCount: row ? 1 : 0 }); }
  updateMany(filter, update) { this.rows.filter((item) => matches(item, filter)).forEach((row) => { if (update.$set) Object.assign(row, update.$set); }); return Promise.resolve({}); }
}

function setup() {
  const userA = oid();
  const workspaceA = oid();
  const config = { enabled: true, issuer: 'https://api.example.com', resourceUri: 'https://mcp.example.com', cookieSecret: 'c'.repeat(40), tokenHashSecret: 't'.repeat(40), authorizationCodeSeconds: 60, accessTokenSeconds: 600, refreshTokenSeconds: 3600 };
  const client = new Store([{ clientId: 'chatgpt', name: 'ChatGPT', redirectUris: ['https://chatgpt.example/callback'], allowedScopes: [MCP_UPLOAD_SCOPE], active: true }]);
  const codes = new Store(); const access = new Store(); const refresh = new Store();
  const users = new Store([{ _id: userA, isActive: true, role: 'business_owner' }]);
  const oauth = createOAuthService({ config, clientModel: client, codeModel: codes, accessModel: access, refreshModel: refresh, userModel: users, workspaceAccess: async (workspace, user) => String(workspace) === String(workspaceA) && String(user) === String(userA) ? { role: 'business_owner' } : null });
  return { oauth, userA, workspaceA, config, access, refresh };
}

test('OAuth authorization code is PKCE-bound and exchanged once', async () => {
  const { oauth, userA, workspaceA } = setup();
  const verifier = 'verifier-value';
  const challenge = (await import('node:crypto')).createHash('sha256').update(verifier).digest('base64url');
  const started = await oauth.beginAuthorization({ clientId: 'chatgpt', redirectUri: 'https://chatgpt.example/callback', responseType: 'code', scope: MCP_UPLOAD_SCOPE, state: 'state-1', codeChallenge: challenge, codeChallengeMethod: 'S256', resource: 'https://mcp.example.com', browserBinding: 'browser-1' });
  const redirect = await oauth.approveAuthorization({ transaction: started.transaction, browserBinding: 'browser-1', userId: userA, workspaceId: workspaceA });
  const code = new URL(redirect).searchParams.get('code');
  assert.ok(code, redirect);
  const issued = await oauth.exchangeCode({ code, clientId: 'chatgpt', redirectUri: 'https://chatgpt.example/callback', codeVerifier: verifier });
  assert.equal(issued.token_type, 'Bearer');
  await assert.rejects(() => oauth.exchangeCode({ code, clientId: 'chatgpt', redirectUri: 'https://chatgpt.example/callback', codeVerifier: verifier }), /invalid oauth request|authorization code/i);
});

test('MCP access validation rechecks user and workspace authorization', async () => {
  const { oauth, userA, workspaceA, access } = setup();
  // Exercise the public flow so the token is never constructed outside the service.
  const verifier = 'another-verifier';
  const challenge = (await import('node:crypto')).createHash('sha256').update(verifier).digest('base64url');
  const started = await oauth.beginAuthorization({ clientId: 'chatgpt', redirectUri: 'https://chatgpt.example/callback', responseType: 'code', scope: MCP_UPLOAD_SCOPE, codeChallenge: challenge, codeChallengeMethod: 'S256', resource: 'https://mcp.example.com', browserBinding: 'browser-2' });
  const redirect = await oauth.approveAuthorization({ transaction: started.transaction, browserBinding: 'browser-2', userId: userA, workspaceId: workspaceA });
  const code = new URL(redirect).searchParams.get('code');
  const tokens = await oauth.exchangeCode({ code, clientId: 'chatgpt', redirectUri: 'https://chatgpt.example/callback', codeVerifier: verifier });
  const identity = await oauth.authenticateAccessToken(tokens.access_token);
  assert.equal(String(identity.user._id), String(userA));
  assert.equal(String(identity.workspaceId), String(workspaceA));
  access.rows[0].revokedAt = new Date();
  await assert.rejects(() => oauth.authenticateAccessToken(tokens.access_token), /token/i);
});

test('refresh tokens rotate and reuse revokes the token family', async () => {
  const { oauth, userA, workspaceA } = setup();
  const verifier = 'refresh-verifier';
  const challenge = (await import('node:crypto')).createHash('sha256').update(verifier).digest('base64url');
  const started = await oauth.beginAuthorization({ clientId: 'chatgpt', redirectUri: 'https://chatgpt.example/callback', responseType: 'code', scope: MCP_UPLOAD_SCOPE, codeChallenge: challenge, codeChallengeMethod: 'S256', resource: 'https://mcp.example.com', browserBinding: 'browser-refresh' });
  const redirect = await oauth.approveAuthorization({ transaction: started.transaction, browserBinding: 'browser-refresh', userId: userA, workspaceId: workspaceA });
  const code = new URL(redirect).searchParams.get('code');
  const first = await oauth.exchangeCode({ code, clientId: 'chatgpt', redirectUri: 'https://chatgpt.example/callback', codeVerifier: verifier });
  const second = await oauth.refresh(first.refresh_token, 'chatgpt');
  assert.notEqual(second.refresh_token, first.refresh_token);
  await assert.rejects(() => oauth.refresh(first.refresh_token, 'chatgpt'), /refresh token family/i);
});
