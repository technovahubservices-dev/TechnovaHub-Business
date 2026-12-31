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
      clientBusinessId: clientBusinessId || '',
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
      const grantedPermissions = typeof exchanged.raw?.scope === 'string' ? exchanged.raw.scope.split(/[,\s]+/).filter(Boolean) : [];
      logger.info?.('Instagram OAuth token exchanged', { tokenType: exchanged.tokenType || 'Bearer', grantedPermissions, hasExpiry: Boolean(exchanged.expiresAt) });
      let accounts = await graphService.listAssignedAccounts(exchanged.accessToken);
      let discoverySource = 'user_assigned_instagram_accounts';
      if (!accounts.length && typeof graphService.listBusinesses === 'function' && typeof graphService.listBusinessInstagramAccounts === 'function') {
        discoverySource = 'business_portfolio_owned_instagram_assets';
        try {
          const businesses = await graphService.listBusinesses(exchanged.accessToken);
          const portfolioResults = await Promise.allSettled(businesses.map((business) => graphService.listBusinessInstagramAccounts(exchanged.accessToken, business.id)));
          const portfolioAccounts = [];
          portfolioResults.forEach((result, index) => {
            if (result.status === 'fulfilled') {
              if (Array.isArray(result.value)) portfolioAccounts.push(...result.value);
              return;
            }
            logger.warn?.('Instagram Business Portfolio lookup skipped', {
              discoverySource,
              businessId: businesses[index]?.id ? String(businesses[index].id) : undefined,
              code: result.reason?.code || 'instagram_provider_error',
              providerCode: result.reason?.providerCode,
              httpStatus: result.reason?.httpStatus || result.reason?.status,
              providerMessage: result.reason?.safeMessage,
            });
          });
          const seen = new Set();
          accounts = portfolioAccounts.filter((account) => account?.id && !seen.has(String(account.id)) && seen.add(String(account.id)));
          logger.info?.('Instagram account discovery completed', { discoverySource, businessCount: businesses.length, accountCount: accounts.length });
        } catch (portfolioError) {
          logger.warn?.('Instagram Business Portfolio discovery unavailable', {
            discoverySource,
            code: portfolioError?.code || 'instagram_provider_error',
            providerCode: portfolioError?.providerCode,
            httpStatus: portfolioError?.httpStatus || portfolioError?.status,
            providerMessage: portfolioError?.safeMessage,
          });
        }
      }
      if (!accounts.length) logger.warn?.('Instagram account discovery returned no authorized accounts', { discoverySource, accountCount: 0 });
      if (!accounts.length) return { result: 'account_unavailable', consumed: true };
      let selectedAccount = accounts.length === 1 ? accounts[0] : null;
      // Portfolio discovery already supplied the IG user ID and username from
      // the authorized asset edge. Do not re-query that ID as a top-level
      // Instagram node with the OAuth user token.
      if (selectedAccount && discoverySource !== 'business_portfolio_owned_instagram_assets') {
        try {
          selectedAccount = await graphService.getAccount(exchanged.accessToken, selectedAccount.id);
        } catch (error) {
          if (error instanceof InstagramGraphError && error.authRequired) throw error;
          logger.warn?.('Instagram account details were not returned', { code: error?.code || 'instagram_account_details_unavailable' });
        }
      }
      let me = null;
      try {
        me = await graphService.getMe(exchanged.accessToken);
      } catch (error) {
        if (error instanceof InstagramGraphError && error.authRequired) throw error;
        logger.warn?.('Instagram client business identity was not returned', { code: error?.code || 'instagram_client_identity_unavailable' });
      }
      const connection = await saveConnection({ workspace: claimed.workspace, connectedBy: claimed.initiatedBy, token: exchanged.accessToken, tokenType: exchanged.tokenType, expiresAt: exchanged.expiresAt, clientBusinessId: me?.client_business_id, metaUserId: me?.id, grantedPermissions, account: selectedAccount, accounts });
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
    const { connection } = await getCredential(workspace, connectionId);
    const account = {
      id: String(connection.instagramAccountId),
      username: connection.instagramUsername || '',
      accountType: connection.accountType || 'UNKNOWN',
    };
    await connectionModel.updateOne(
      { _id: connection._id, workspace, status: 'CONNECTED' },
      { $set: { instagramUsername: account.username, lastVerifiedAt: new Date() } },
    );
    return account;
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
    const connection = await connectionModel.findOne({ _id: connectionId, workspace, status: 'PENDING_SELECTION', connectedBy: userId }).select('+credentials +pendingAccounts +tokenMetadata').lean();
    const selected = normalizeAccounts(connection?.pendingAccounts).find((item) => item.id === String(accountId));
    if (!connection || !selected?.id || !connection.credentials?.accessToken) return null;
    const token = decryptToken(connection.credentials.accessToken, config.encryptionKey, tokenContext(workspace, connection._id));
    // The pending account list is the authenticated OAuth discovery result.
    // Business Portfolio accounts must not be re-read as /{ig_user_id}; that
    // direct node lookup is not available for this token context.
    const selectedIdentity = { id: selected.id, username: selected.username, accountType: selected.accountType };
    const matching = await connectionModel.findOne({ workspace, instagramAccountId: selectedIdentity.id }).select('+credentials').lean();
    const now = new Date();
    const commonFields = {
      connectedBy: userId,
      instagramAccountId: selectedIdentity.id,
      instagramUsername: selectedIdentity.username,
      accountType: selectedIdentity.accountType || 'UNKNOWN',
      status: 'CONNECTED',
      lastVerifiedAt: now,
      pendingAccounts: [],
      disconnectedAt: null,
      ...(connection.metaUserId ? { metaUserId: connection.metaUserId } : {}),
    };

    // A disconnected historical row may still own the unique workspace/account
    // identity. Reuse that row so publication history keeps its connection ID.
    if (matching && String(matching._id) !== String(connection._id)) {
      if (matching.status === 'CONNECTED') {
        await connectionModel.updateOne({ _id: connection._id, workspace, connectedBy: userId, status: 'PENDING_SELECTION' }, { $set: { status: 'DISCONNECTED', disconnectedAt: now }, $unset: { credentials: 1, tokenMetadata: 1, pendingAccounts: 1 } });
        return publicConnection(matching);
      }
      if (matching.status === 'PENDING_SELECTION' && String(matching.connectedBy) !== String(userId)) {
        throw Object.assign(new Error('That Instagram account is already pending for another workspace member.'), { status: 409, code: 'instagram_account_selection_conflict' });
      }
      if (!['DISCONNECTED', 'RECONNECT_REQUIRED', 'PENDING_SELECTION'].includes(matching.status)) return null;
      const targetCredentials = { accessToken: encryptToken(token, config.encryptionKey, tokenContext(workspace, matching._id)), tokenType: connection.credentials.tokenType || 'Bearer', expiresAt: connection.credentials.expiresAt };
      const reused = await connectionModel.findOneAndUpdate(
        { _id: matching._id, workspace, instagramAccountId: selectedIdentity.id, status: matching.status },
        { $set: { ...commonFields, connectedAt: matching.connectedAt || now, credentials: targetCredentials, tokenMetadata: { tokenType: targetCredentials.tokenType, expiresAt: targetCredentials.expiresAt } } },
        { new: true },
      ).lean();
      if (reused) {
        await connectionModel.updateOne({ _id: connection._id, workspace, connectedBy: userId, status: 'PENDING_SELECTION' }, { $set: { status: 'DISCONNECTED', disconnectedAt: now }, $unset: { credentials: 1, tokenMetadata: 1, pendingAccounts: 1 } });
        return publicConnection(reused);
      }
      const raced = await connectionModel.findOne({ _id: matching._id, workspace, instagramAccountId: selectedIdentity.id }).lean();
      if (raced?.status === 'CONNECTED') {
        await connectionModel.updateOne({ _id: connection._id, workspace, connectedBy: userId, status: 'PENDING_SELECTION' }, { $set: { status: 'DISCONNECTED', disconnectedAt: now }, $unset: { credentials: 1, tokenMetadata: 1, pendingAccounts: 1 } });
        return publicConnection(raced);
      }
      throw Object.assign(new Error('Instagram account selection changed concurrently. Try again.'), { status: 409, code: 'instagram_account_selection_conflict' });
    }

    let updated;
    try {
      updated = await connectionModel.findOneAndUpdate(
        { _id: connection._id, workspace, connectedBy: userId, status: 'PENDING_SELECTION', instagramAccountId: { $in: ['', null] } },
        { $set: { ...commonFields, connectedAt: connection.connectedAt || now } },
        { new: true },
      ).lean();
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const winner = await connectionModel.findOne({ workspace, instagramAccountId: selectedIdentity.id }).lean();
      if (winner?.status === 'CONNECTED') {
        await connectionModel.updateOne({ _id: connection._id, workspace, connectedBy: userId, status: 'PENDING_SELECTION' }, { $set: { status: 'DISCONNECTED', disconnectedAt: now }, $unset: { credentials: 1, tokenMetadata: 1, pendingAccounts: 1 } });
        return publicConnection(winner);
      }
      throw Object.assign(new Error('Instagram account selection changed concurrently. Try again.'), { status: 409, code: 'instagram_account_selection_conflict', cause: error });
    }
    if (!updated) {
      const winner = await connectionModel.findOne({ workspace, instagramAccountId: selectedIdentity.id }).lean();
      if (winner?.status === 'CONNECTED') return publicConnection(winner);
    }
    if (updated && typeof connectionModel.updateMany === 'function') {
      await connectionModel.updateMany(
        { workspace, connectedBy: userId, status: 'PENDING_SELECTION', _id: { $ne: connection._id } },
        { $set: { status: 'DISCONNECTED', disconnectedAt: now }, $unset: { credentials: 1, tokenMetadata: 1, pendingAccounts: 1 } },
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
