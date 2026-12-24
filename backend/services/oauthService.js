import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import mongoose from 'mongoose';
import OAuthClient from '../models/OAuthClient.js';
import OAuthAuthorizationCode from '../models/OAuthAuthorizationCode.js';
import OAuthAccessToken from '../models/OAuthAccessToken.js';
import OAuthRefreshToken from '../models/OAuthRefreshToken.js';
import User from '../models/User.js';
import { getWorkspaceAccess } from './workspaceAuthorization.js';

export const MCP_UPLOAD_SCOPE = 'gmbot:media.upload';
const SUPPORTED_SCOPES = new Set([MCP_UPLOAD_SCOPE]);
const token = () => randomBytes(32).toString('base64url');
const hash = (value, secret) => createHmac('sha256', secret).update(value).digest('hex');
const pkce = (value) => createHash('sha256').update(value).digest('base64url');
const invalid = (message = 'Invalid OAuth request.') => Object.assign(new Error(message), { status: 400, code: 'oauth_invalid_request' });
const unauthorized = (message = 'Invalid or expired OAuth token.') => Object.assign(new Error(message), { status: 401, code: 'oauth_invalid_token' });

function exactRedirect(client, redirectUri) {
  return Boolean(client?.redirectUris?.some((value) => value === redirectUri));
}

function scopes(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/\s+/);
  return [...new Set(list.filter(Boolean))];
}

function verifyPkce(verifier, challenge) {
  const actual = Buffer.from(pkce(verifier));
  const expected = Buffer.from(challenge);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function locationWithQuery(uri, values) {
  const target = new URL(uri);
  Object.entries(values).forEach(([key, value]) => { if (value !== undefined && value !== null) target.searchParams.set(key, String(value)); });
  return target.toString();
}

export function createOAuthService({ config, clientModel = OAuthClient, codeModel = OAuthAuthorizationCode, accessModel = OAuthAccessToken, refreshModel = OAuthRefreshToken, userModel = User, workspaceAccess = getWorkspaceAccess } = {}) {
  if (!config?.enabled) return null;

  async function beginAuthorization(input) {
    const { clientId, redirectUri, responseType, scope, state, codeChallenge, codeChallengeMethod = 'S256', resource, browserBinding } = input;
    if (responseType !== 'code' || !clientId || !redirectUri || !codeChallenge || codeChallengeMethod !== 'S256') throw invalid();
    const client = await clientModel.findOne({ clientId, active: true }).lean();
    if (!client || !exactRedirect(client, redirectUri)) throw invalid('The OAuth client or redirect URI is not registered.');
    const requested = scopes(scope);
    if (!requested.length || requested.some((item) => !SUPPORTED_SCOPES.has(item) || !client.allowedScopes.includes(item))) throw invalid('The requested OAuth scope is not allowed.');
    if (resource !== config.resourceUri) throw invalid('The OAuth resource is invalid.');
    const transaction = token();
    await codeModel.create({ transactionHash: hash(transaction, config.tokenHashSecret), clientId, redirectUri, state, codeChallenge, codeChallengeMethod, resource, scope: requested, browserBindingHash: hash(browserBinding, config.cookieSecret), expiresAt: new Date(Date.now() + config.authorizationCodeSeconds * 1000) });
    return { transaction, client: { clientId: client.clientId, name: client.name }, scope: requested };
  }

  async function approveAuthorization({ transaction, browserBinding, userId, workspaceId }) {
    if (!mongoose.isObjectIdOrHexString(workspaceId)) throw invalid('A valid workspace selection is required.');
    const record = await codeModel.findOne({ transactionHash: hash(transaction, config.tokenHashSecret), approvedAt: { $exists: false }, consumedAt: { $exists: false }, expiresAt: { $gt: new Date() } }).lean();
    if (!record || hash(browserBinding, config.cookieSecret) !== record.browserBindingHash) throw invalid('The OAuth authorization request expired or is not bound to this browser.');
    const user = await userModel.findOne({ _id: userId, isActive: true }).select('_id').lean();
    const access = await workspaceAccess(workspaceId, userId);
    if (!user || !access || !['business_owner', 'administrator'].includes(access.role)) throw Object.assign(new Error('You are not authorized to connect this workspace.'), { status: 403, code: 'oauth_workspace_denied' });
    const code = token();
    const updated = await codeModel.findOneAndUpdate({ _id: record._id, approvedAt: { $exists: false }, expiresAt: { $gt: new Date() } }, { $set: { user: user._id, workspace: workspaceId, approvedAt: new Date(), codeHash: hash(code, config.tokenHashSecret) } }, { new: true }).lean();
    if (!updated) throw invalid('The OAuth authorization request was already completed.');
    return locationWithQuery(updated.redirectUri, { code, state: updated.state });
  }

  async function issueTokens({ user, workspace, clientId, scope, familyId = randomUUID() }) {
    const accessToken = token();
    const refreshToken = token();
    const common = { clientId, user, workspace, issuer: config.issuer, audience: config.resourceUri, scope, familyId };
    await accessModel.create({ ...common, tokenHash: hash(accessToken, config.tokenHashSecret), expiresAt: new Date(Date.now() + config.accessTokenSeconds * 1000) });
    await refreshModel.create({ ...common, tokenHash: hash(refreshToken, config.tokenHashSecret), expiresAt: new Date(Date.now() + config.refreshTokenSeconds * 1000) });
    return { accessToken, refreshToken };
  }

  async function exchangeCode({ code, clientId, redirectUri, codeVerifier }) {
    if (!code || !clientId || !redirectUri || !codeVerifier) throw invalid();
    const record = await codeModel.findOne({ codeHash: hash(code, config.tokenHashSecret), clientId, consumedAt: { $exists: false }, expiresAt: { $gt: new Date() } }).lean();
    if (!record || record.redirectUri !== redirectUri || !record.approvedAt || !record.user || !record.workspace || !verifyPkce(codeVerifier, record.codeChallenge)) throw invalid('The authorization code is invalid or expired.');
    const consumed = await codeModel.updateOne({ _id: record._id, consumedAt: { $exists: false } }, { $set: { consumedAt: new Date() } });
    if (consumed.modifiedCount !== 1) throw invalid('The authorization code has already been used.');
    const issued = await issueTokens({ user: record.user, workspace: record.workspace, clientId, scope: record.scope });
    return { token_type: 'Bearer', access_token: issued.accessToken, refresh_token: issued.refreshToken, expires_in: config.accessTokenSeconds, scope: record.scope.join(' ') };
  }

  async function authenticateAccessToken(raw, requiredScope = MCP_UPLOAD_SCOPE) {
    if (!raw) throw unauthorized();
    const record = await accessModel.findOne({ tokenHash: hash(raw, config.tokenHashSecret), issuer: config.issuer, audience: config.resourceUri, expiresAt: { $gt: new Date() }, revokedAt: { $exists: false }, scope: requiredScope }).lean();
    if (!record) throw unauthorized();
    const user = await userModel.findOne({ _id: record.user, isActive: true }).select('_id name email role isActive activeWorkspace').lean();
    const access = await workspaceAccess(record.workspace, record.user);
    if (!user || !access || !['business_owner', 'administrator'].includes(access.role)) throw unauthorized();
    return { user, workspaceId: record.workspace, role: access.role, tokenId: record._id };
  }

  async function refresh(raw, clientId) {
    const record = await refreshModel.findOne({ tokenHash: hash(raw, config.tokenHashSecret), clientId }).lean();
    if (!record) throw invalid('The refresh token is invalid.');
    if (record.usedAt || record.revokedAt) { await refreshModel.updateMany({ familyId: record.familyId }, { $set: { revokedAt: new Date() } }); throw invalid('The refresh token family has been revoked.'); }
    if (record.expiresAt <= new Date()) throw invalid('The refresh token has expired.');
    const user = await userModel.findOne({ _id: record.user, isActive: true }).select('_id').lean();
    const workspace = await workspaceAccess(record.workspace, record.user);
    if (!user || !workspace || !['business_owner', 'administrator'].includes(workspace.role)) {
      await Promise.all([accessModel.updateMany({ familyId: record.familyId }, { $set: { revokedAt: new Date() } }), refreshModel.updateMany({ familyId: record.familyId }, { $set: { revokedAt: new Date() } })]);
      throw unauthorized('The OAuth grant is no longer authorized.');
    }
    const rotated = await refreshModel.updateOne({ _id: record._id, usedAt: { $exists: false }, revokedAt: { $exists: false } }, { $set: { usedAt: new Date() } });
    if (rotated.modifiedCount !== 1) throw invalid('The refresh token has already been used.');
    const issued = await issueTokens({ user: record.user, workspace: record.workspace, clientId, scope: record.scope, familyId: record.familyId });
    await refreshModel.updateOne({ _id: record._id }, { $set: { replacedByHash: hash(issued.refreshToken, config.tokenHashSecret) } });
    return { token_type: 'Bearer', access_token: issued.accessToken, refresh_token: issued.refreshToken, expires_in: config.accessTokenSeconds, scope: record.scope.join(' ') };
  }

  async function revoke(raw) {
    const tokenHash = hash(raw, config.tokenHashSecret);
    const access = await accessModel.findOne({ tokenHash }).select('familyId').lean();
    const refresh = access ? null : await refreshModel.findOne({ tokenHash }).select('familyId').lean();
    if (access?.familyId || refresh?.familyId) {
      await Promise.all([accessModel.updateMany({ familyId: access?.familyId || refresh.familyId }, { $set: { revokedAt: new Date() } }), refreshModel.updateMany({ familyId: access?.familyId || refresh.familyId }, { $set: { revokedAt: new Date() } })]);
    }
  }

  return { beginAuthorization, approveAuthorization, exchangeCode, authenticateAccessToken, refresh, revoke };
}
