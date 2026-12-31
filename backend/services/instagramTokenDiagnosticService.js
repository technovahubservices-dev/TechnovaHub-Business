import InstagramConnection from '../models/InstagramConnection.js';
import mongoose from 'mongoose';
import { decryptToken } from '../utils/tokenEncryption.js';
import { createInstagramGraphService } from './instagramGraphService.js';

const REQUIRED_PERMISSIONS = ['instagram_basic', 'instagram_content_publish'];
const tokenContext = (workspace, connectionId) => `instagram:${workspace}:${connectionId}:access`;
const safeCode = (value) => String(value ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 120);

function permissionSummary(data) {
  const granularScopes = Array.isArray(data?.granular_scopes)
    ? data.granular_scopes
      .filter((item) => item?.scope)
      .map((item) => ({ scope: safeCode(item.scope), targetIds: Array.isArray(item.target_ids) ? item.target_ids.map(safeCode).filter(Boolean).slice(0, 100) : [] }))
    : [];
  const scopes = [...new Set([
    ...(Array.isArray(data?.scopes) ? data.scopes : []),
    ...granularScopes.map((item) => item.scope),
  ].map(safeCode).filter(Boolean))];
  return {
    scopes,
    granularScopes,
    required: Object.fromEntries(REQUIRED_PERMISSIONS.map((permission) => [permission, scopes.includes(permission)])),
    missing: REQUIRED_PERMISSIONS.filter((permission) => !scopes.includes(permission)),
  };
}

export function createInstagramTokenDiagnosticService({ config, connectionModel = InstagramConnection, fetchImpl = globalThis.fetch, graphService = null } = {}) {
  if (!config?.enabled) throw Object.assign(new Error('Instagram Unified Login is not configured.'), { code: 'instagram_not_configured', status: 503 });
  const graph = graphService || createInstagramGraphService({ config, fetchImpl });

  async function debugToken({ workspace, connectionId, selectedInstagramAccountId } = {}) {
    if (!mongoose.isObjectIdOrHexString(connectionId)) throw Object.assign(new Error('A valid connectionId is required.'), { code: 'instagram_connection_id_invalid', status: 400 });
    if (typeof selectedInstagramAccountId !== 'string' || !selectedInstagramAccountId.trim() || /[/?#]/.test(selectedInstagramAccountId)) throw Object.assign(new Error('A valid instagramAccountId is required.'), { code: 'instagram_account_id_required', status: 400 });
    const connection = await connectionModel.findOne({ _id: connectionId, workspace }).select('+credentials +tokenMetadata +pendingAccounts').lean();
    if (!connection) throw Object.assign(new Error('Instagram connection was not found in this workspace.'), { code: 'instagram_connection_not_found', status: 404 });
    if (String(connection.instagramAccountId || '') !== selectedInstagramAccountId.trim()) throw Object.assign(new Error('The selected Instagram account does not match this connection.'), { code: 'instagram_account_mismatch', status: 409 });
    if (connection.status !== 'CONNECTED' || !connection.credentials?.accessToken) throw Object.assign(new Error('The Instagram connection is not currently authorized.'), { code: 'instagram_connection_not_authorized', status: 409 });

    let token;
    try {
      token = decryptToken(connection.credentials.accessToken, config.encryptionKey, tokenContext(workspace, connection._id));
    } catch {
      throw Object.assign(new Error('The Instagram connection token could not be read.'), { code: 'instagram_token_unavailable', status: 409 });
    }

    const url = new URL(`https://graph.facebook.com/${config.graphApiVersion}/debug_token`);
    url.searchParams.set('input_token', token);
    url.searchParams.set('access_token', `${config.appId}|${config.appSecret}`);
    let response;
    let body;
    try {
      response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
      const raw = await response.text();
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    } catch {
      throw Object.assign(new Error('Meta token debugging was unavailable.'), { code: 'instagram_token_debug_unreachable', status: 502 });
    }
    if (!response.ok || !body?.data || typeof body.data !== 'object') {
      throw Object.assign(new Error('Meta rejected the token diagnostic request.'), { code: 'instagram_token_debug_failed', status: 502 });
    }

    const debug = body.data;
    const permissions = permissionSummary(debug);
    let ownedAssetMatch = null;
    let ownedAssetLookupCode = null;
    try {
      const businesses = await graph.listBusinesses(token);
      const accounts = (await Promise.all(businesses.map((business) => graph.listBusinessInstagramAccounts(token, business.id))))
        .flat()
        .filter((account, index, all) => account?.id && all.findIndex((candidate) => String(candidate.id) === String(account.id)) === index);
      ownedAssetMatch = accounts.some((account) => String(account.id) === String(connection.instagramAccountId));
    } catch (error) {
      ownedAssetLookupCode = safeCode(error?.providerCode || error?.code || 'owned_instagram_assets_unavailable');
    }

    const appId = debug.app_id ? String(debug.app_id) : null;
    const storedInstagramAccountId = connection.instagramAccountId ? String(connection.instagramAccountId) : null;
    const selectedId = String(selectedInstagramAccountId);
    return {
      token: {
        isValid: debug.is_valid === true,
        appId,
        appIdMatchesConfigured: appId === String(config.appId),
        userId: debug.user_id ? String(debug.user_id) : null,
        expiresAt: debug.expires_at ?? null,
        permissions: permissions.scopes,
        granularPermissions: permissions.granularScopes,
        requiredPermissions: permissions.required,
        missingPermissions: permissions.missing,
      },
      connection: {
        connectionId: String(connection._id),
        status: connection.status,
        instagramAccountId: storedInstagramAccountId,
        instagramUsername: connection.instagramUsername || null,
        grantedPermissions: Array.isArray(connection.grantedPermissions) ? connection.grantedPermissions.map(safeCode).filter(Boolean) : [],
        lastVerifiedAt: connection.lastVerifiedAt || null,
      },
      account: {
        selectedInstagramAccountId: selectedId,
        selectedAccountMatchesStored: selectedId === storedInstagramAccountId,
        ownedInstagramAssetsMatchStored: ownedAssetMatch,
        ownedInstagramAssetsLookupCode: ownedAssetLookupCode,
      },
    };
  }

  return { debugToken };
}
