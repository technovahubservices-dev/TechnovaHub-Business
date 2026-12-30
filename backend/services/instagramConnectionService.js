import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import InstagramConnection from '../models/InstagramConnection.js';
import { decryptToken, encryptToken } from '../utils/tokenEncryption.js';
import { createInstagramGraphService, InstagramGraphError } from './instagramGraphService.js';
import { createInstagramOAuthService } from './instagramOAuthService.js';

const tokenContext = (workspace, connectionId) => `instagram:${workspace}:${connectionId}:access`;
const publicConnection = (connection) => {
  if (!connection) return null;
  return {
    connectionId: String(connection._id),
    workspace: String(connection.workspace),
    instagramAccountId: connection.instagramAccountId || null,
    instagramUsername: connection.instagramUsername || null,
    accountType: connection.accountType || 'UNKNOWN',
    status: connection.status,
    grantedPermissions: connection.grantedPermissions || [],
    connectedAt: connection.connectedAt,
    lastVerifiedAt: connection.lastVerifiedAt,
    ...(connection.pendingAccounts ? { pendingAccounts: connection.pendingAccounts.map((item) => ({ id: item.id, username: item.username, accountType: item.accountType })) } : {}),
  };
};

function normalizeAccounts(accounts) {
  return (Array.isArray(accounts) ? accounts : []).filter((item) => item?.id).map((item) => ({ id: String(item.id), username: String(item.username || ''), accountType: String(item.accountType || 'UNKNOWN') }));
}

export function createInstagramConnectionService({ config, connectionModel = InstagramConnection, oauthService = createInstagramOAuthService({ config }), graphService = createInstagramGraphService({ config }), logger = console } = {}) {
  if (!config?.enabled) throw new Error('Instagram Unified Login is not configured.');

  async function start(userId, workspaceId) {
    return oauthService.start({ userId, workspaceId });
  }

  async function saveConnection({ workspace, connectedBy, token, tokenType, expiresAt, clientBusinessId, metaUserId, grantedPermissions, account, accounts }) {
    const selected = account ? normalizeAccounts([account])[0] : null;
    const existing = selected
      ? await connectionModel.findOne({ workspace, instagramAccountId: selected.id }).select('+credentials').lean()
      : await connectionModel.findOne({ workspace, connectedBy, status: 'PENDING_SELECTION' }).select('+credentials').lean();
    const id = existing?._id || new mongoose.Types.ObjectId();
    const encrypted = encryptToken(token, config.encryptionKey, tokenContext(workspace, id));
    const accountType = selected?.accountType && selected.accountType !== 'UNKNOWN'
      ? selected.accountType
      : (existing?.accountType || 'UNKNOWN');
    const update = {
      workspace,
      connectedBy,
      ...(selected ? { instagramAccountId: selected.id, instagramUsername: selected.username, accountType } : { instagramAccountId: '', instagramUsername: '', accountType: 'UNKNOWN' }),
      credentials: { accessToken: encrypted, tokenType, expiresAt },
      tokenMetadata: { tokenType, expiresAt, clientBusinessId: clientBusinessId || '' },
      grantedPermissions: Array.isArray(grantedPermissions) ? grantedPermissions.slice(0, 50) : [],
      status: selected ? 'CONNECTED' : 'PENDING_SELECTION',
      ...(selected ? { connectedAt: existing?.connectedAt || new Date(), lastVerifiedAt: new Date(), pendingAccounts: [] } : { pendingAccounts: normalizeAccounts(accounts) }),
      ...(metaUserId ? { metaUserId: String(metaUserId) } : {}),
      ...(selected ? { disconnectedAt: null } : {}),
    };
    if (existing) {
      const result = await connectionModel.findOneAndUpdate({ _id: id, workspace }, { $set: update }, { new: true }).select('+credentials').lean();
      if (typeof connectionModel.updateMany === 'function') {
        await connectionModel.updateMany(
          { workspace, connectedBy, status: 'PENDING_SELECTION', _id: { $ne: id } },
          { $set: { status: 'DISCONNECTED', disconnectedAt: new Date() }, $unset: { credentials: 1, tokenMetadata: 1, pendingAccounts: 1 } },
        );
      }
      return result;
    }
    const result = await connectionModel.create({ _id: id, ...update });
    if (typeof connectionModel.updateMany === 'function') {
      await connectionModel.updateMany(
        { workspace, connectedBy, status: 'PENDING_SELECTION', _id: { $ne: id } },
        { $set: { status: 'DISCONNECTED', disconnectedAt: new Date() }, $unset: { credentials: 1, tokenMetadata: 1, pendingAccounts: 1 } },
      );
    }
    return result;
  }

  async function callback({ state, browser, code, error }) {
    const claimed = await oauthService.claim({ state, browser });
    if (!claimed) return { result: 'invalid_state', consumed: false };
    if (error) return { result: 'cancelled', consumed: true };
    try {
      const exchanged = await oauthService.exchangeCode(code);
        let accounts = await graphService.listAssignedAccounts(exchanged.accessToken);
        let discoverySource = 'user_assigned_instagram_accounts';
        if (!accounts.length && typeof graphService.listBusinesses === 'function' && typeof graphService.listBusinessInstagramAccounts === 'function') {
          const businesses = await graphService.listBusinesses(exchanged.accessToken);
          const portfolioAccounts = await Promise.all(businesses.map((business) => graphService.listBusinessInstagramAccounts(exchanged.accessToken, business.id)));
          const seen = new Set();
          accounts = portfolioAccounts.flat().filter((account) => account?.id && !seen.has(String(account.id)) && seen.add(String(account.id)));
          discoverySource = 'business_portfolio_instagram_accounts';
          logger.info?.('Instagram account discovery completed', { discoverySource, businessCount: businesses.length, accountCount: accounts.length });
        }
        if (!accounts.length) logger.warn?.('Instagram account discovery returned no authorized accounts', { discoverySource, accountCount: 0 });
      if (!accounts.length) return { result: 'account_unavailable', consumed: true };
        let selectedAccount = accounts.length === 1 ? accounts[0] : null;
        if (selectedAccount) {
          try {
            selectedAccount = await graphService.getAccount(exchanged.accessToken, selectedAccount.id);
          } catch (error) {
            if (error instanceof InstagramGraphError && error.authRequired) throw error;
            console.warn('Instagram account details were not returned', { code: error?.code || 'instagram_account_details_unavailable' });
          }
        }
        let me = null;
        try {
          me = await graphService.getMe(exchanged.accessToken);
        } catch (error) {
          if (error instanceof InstagramGraphError && error.authRequired) throw error;
          console.warn('Instagram client business identity was not returned', { code: error?.code || 'instagram_client_identity_unavailable' });
        }
      const grantedPermissions = typeof exchanged.raw?.scope === 'string' ? exchanged.raw.scope.split(/\s+/).filter(Boolean) : [];
        const connection = await saveConnection({ workspace: claimed.workspace, connectedBy: claimed.initiatedBy, token: exchanged.accessToken, tokenType: exchanged.tokenType, expiresAt: exchanged.expiresAt, metaUserId: me?.id, grantedPermissions, account: selectedAccount, accounts });
      return { result: accounts.length === 1 ? 'connected' : 'select_account', consumed: true, connection: publicConnection(connection) };
    } catch (providerError) {
      console.error('Instagram OAuth callback failed', { code: providerError?.code || 'instagram_oauth_failed', providerCode: providerError?.providerCode, providerMessage: providerError?.safeMessage, httpStatus: providerError?.httpStatus, errorName: providerError?.name });
      return { result: providerError?.code === 'oauth_exchange_failed' ? 'exchange_failed' : 'authorization_failed', consumed: true };
    }
  }

  async function getCredential(workspace, connectionId) {
    const connection = await connectionModel.findOne({ _id: connectionId, workspace, status: 'CONNECTED' }).select('+credentials').lean();
    if (!connection?.credentials?.accessToken) throw Object.assign(new Error('Instagram connection requires authorization.'), { code: 'instagram_reconnect_required', status: 409 });
    if (connection.credentials.expiresAt && new Date(connection.credentials.expiresAt) <= new Date()) {
      await connectionModel.updateOne({ _id: connection._id, workspace }, { $set: { status: 'RECONNECT_REQUIRED' }, $unset: { credentials: 1 } }).catch(() => {});
      throw Object.assign(new Error('Instagram authorization has expired. Reconnect the account.'), { code: 'instagram_reconnect_required', status: 409 });
    }
    return { connection, token: decryptToken(connection.credentials.accessToken, config.encryptionKey, tokenContext(workspace, connection._id)) };
  }

  async function verify({ workspace, connectionId }) {
    const { connection, token } = await getCredential(workspace, connectionId);
    try {
      const account = await graphService.getAccount(token, connection.instagramAccountId);
      const accountUpdate = { instagramUsername: account.username, lastVerifiedAt: new Date() };
      // Current Unified Login account responses do not include account type.
      // Do not replace a previously known value with UNKNOWN during verify.
      if (account.accountType && account.accountType !== 'UNKNOWN') accountUpdate.accountType = account.accountType;
      await connectionModel.updateOne({ _id: connection._id, workspace, status: 'CONNECTED' }, { $set: accountUpdate });
      return account;
    } catch (error) {
      if (error instanceof InstagramGraphError && error.authRequired) {
        await connectionModel.updateOne({ _id: connection._id, workspace }, { $set: { status: 'RECONNECT_REQUIRED' }, $unset: { credentials: 1 } }).catch(() => {});
      }
      throw error;
    }
  }

  async function status(workspace, userId) {
    const filter = userId
      ? { workspace, $or: [{ status: { $nin: ['DISCONNECTED', 'PENDING_SELECTION'] } }, { status: 'PENDING_SELECTION', connectedBy: userId }] }
      : { workspace, status: { $ne: 'DISCONNECTED' } };
    const connections = await connectionModel.find(filter).select('+pendingAccounts').sort({ updatedAt: -1 }).lean();
    return { enabled: true, connected: connections.some((item) => item.status === 'CONNECTED'), connections: connections.map(publicConnection) };
  }

  async function accounts(workspace, connectionId, userId) {
    const connection = await connectionModel.findOne({ _id: connectionId, workspace, status: 'PENDING_SELECTION', ...(userId ? { connectedBy: userId } : {}) }).select('+pendingAccounts').lean();
    return connection ? { connectionId: String(connection._id), accounts: normalizeAccounts(connection.pendingAccounts) } : null;
  }

  async function select({ workspace, userId, connectionId, accountId }) {
    const connection = await connectionModel.findOne({ _id: connectionId, workspace, status: 'PENDING_SELECTION', connectedBy: userId }).select('+credentials +pendingAccounts').lean();
    const selected = normalizeAccounts(connection?.pendingAccounts).find((item) => item.id === String(accountId));
    if (!connection || !selected?.id || !connection.credentials?.accessToken) return null;
    const token = decryptToken(connection.credentials.accessToken, config.encryptionKey, tokenContext(workspace, connection._id));
    const verified = await graphService.getAccount(token, selected.id);
    const updated = await connectionModel.findOneAndUpdate({ _id: connection._id, workspace, connectedBy: userId, status: 'PENDING_SELECTION' }, { $set: { connectedBy: userId, instagramAccountId: verified.id, instagramUsername: verified.username, accountType: verified.accountType, status: 'CONNECTED', connectedAt: new Date(), lastVerifiedAt: new Date(), pendingAccounts: [], ...(connection.metaUserId ? { metaUserId: connection.metaUserId } : {}) } }, { new: true }).lean();
    if (updated && typeof connectionModel.updateMany === 'function') {
      await connectionModel.updateMany(
        { workspace, connectedBy: userId, status: 'PENDING_SELECTION', _id: { $ne: connection._id } },
        { $set: { status: 'DISCONNECTED', disconnectedAt: new Date() }, $unset: { credentials: 1, tokenMetadata: 1, pendingAccounts: 1 } },
      );
    }
    return publicConnection(updated);
  }

  async function disconnect({ workspace, connectionId }) {
    const connection = await connectionModel.findOne({ _id: connectionId, workspace }).select('+credentials').lean();
    if (!connection) return false;
    if (connection.credentials?.accessToken) {
      try {
        const token = decryptToken(connection.credentials.accessToken, config.encryptionKey, tokenContext(workspace, connection._id));
        await graphService.revoke(token);
      } catch (error) {
        // Local disconnect must remain possible when a legacy/corrupt token
        // cannot be decrypted. Never log the token, key, or provider message.
        console.warn('Instagram provider revocation skipped during disconnect', { code: error?.providerCode || error?.code || 'instagram_token_unavailable', errorName: error?.name });
      }
    }
    await connectionModel.updateOne({ _id: connection._id, workspace }, { $set: { status: 'DISCONNECTED', disconnectedAt: new Date() }, $unset: { credentials: 1, tokenMetadata: 1, pendingAccounts: 1 } });
    return true;
  }

  async function access(workspace, connectionId, operation) {
    const { connection, token } = await getCredential(workspace, connectionId);
    try { return await operation({ connection, token }); }
    catch (error) {
      if (error instanceof InstagramGraphError && error.authRequired) await connectionModel.updateOne({ _id: connection._id, workspace }, { $set: { status: 'RECONNECT_REQUIRED' }, $unset: { credentials: 1 } }).catch(() => {});
      throw error;
    }
  }

  return { start, callback, status, accounts, select, disconnect, access, verify, publicConnection, graphService };
}
