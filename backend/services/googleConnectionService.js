import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import GoogleConnection from '../models/GoogleConnection.js';
import User from '../models/User.js';
import { decryptToken, encryptToken } from '../utils/tokenEncryption.js';
import { createGoogleOAuthClient, GOOGLE_SCOPE } from './googleOAuthClient.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';

export const STATE_TTL_MS = 10 * 60_000;
const operationTtl = 30_000;
const refreshWindow = 60_000;
const noncePattern = /^[A-Za-z0-9_-]{43}$/;
const nonce = () => randomBytes(32).toString('base64url');
const digest = (value) => createHash('sha256').update(value).digest('base64url');
const verifierFor = (state, browser) => createHmac('sha256', browser).update(state).digest('base64url');
const tokenContext = (user, kind) => `google:${user}:${kind}`;
const isNonce = (value) => typeof value === 'string' && noncePattern.test(value);
const hasToken = (value) => typeof value === 'string' && value.length > 0;
const hasScope = (value) => typeof value === 'string' && value.split(/\s+/).includes(GOOGLE_SCOPE);
const googleError = (error) => error?.response?.data?.error;
const refreshUnavailable = { connected: false, status: 'refresh_unavailable' };

function available(now) {
  return { $or: [{ operation: { $exists: false } }, { 'operation.expiresAt': { $lte: new Date(now) } }] };
}

function accessExpiry(tokens) {
  const date = new Date(tokens.expiry_date);
  return hasToken(tokens.access_token) && date.getTime() > Date.now() ? date : null;
}

function refreshExpiry(tokens) {
  const seconds = tokens.refresh_token_expires_in;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return undefined;
  const expiry = new Date(Date.now() + seconds * 1000);
  return Number.isFinite(expiry.getTime()) ? expiry : undefined;
}

function publicStatus(connection) {
  if (connection === refreshUnavailable) return refreshUnavailable;
  if (connection?.disconnectPending) return { connected: false, status: 'disconnect_pending' };
  if (connection?.reconnectRequired) return { connected: false, status: 'reauthorization_required' };
  if (!connection?.credentials) return { connected: false, status: 'disconnected' };
  return {
    connected: true,
    status: 'connected',
    connectedAt: connection.connectedAt,
    expiresAt: connection.credentials.expiresAt,
  };
}

export function createGoogleConnectionService(config, google = createGoogleOAuthClient(config)) {
  const { encryptionKey } = config;

  async function claim(filter, update = {}) {
    const now = Date.now();
    const operation = { id: randomUUID(), expiresAt: new Date(now + operationTtl) };
    const connection = await GoogleConnection.findOneAndUpdate({ ...filter, ...available(now) }, {
      ...update,
      $set: { ...update.$set, operation },
    }, { returnDocument: 'after' }).select('+credentials').lean();
    return connection && { connection, lock: { _id: connection._id, 'operation.id': operation.id } };
  }

  async function updateClaimed(lock, changes) {
    const { matchedCount } = await GoogleConnection.updateOne(lock, changes);
    if (matchedCount !== 1) throw new Error('Google connection operation expired.');
  }

  async function release(lock) {
    await GoogleConnection.updateOne(lock, { $unset: { operation: 1 } });
  }

  async function requireReauthorization(lock) {
    await updateClaimed(lock, {
      $set: { reconnectRequired: true },
      $unset: { credentials: 1, connectedAt: 1 },
    });
    return { reconnectRequired: true };
  }

  async function resolve(user, workspace, connectionId) {
    const filter = { user };
    if (workspace) filter.workspace = workspace;
    if (connectionId) filter._id = connectionId;
    let record = await GoogleConnection.findOne(filter).select('+credentials').lean();
    // Backward compatibility for a connection created before workspace association
    // was introduced: only an unassigned connection for this authenticated user may
    // be used, and only after active workspace membership has been verified.
    if (!record && workspace) {
      record = await GoogleConnection.findOne({ user, ...(connectionId ? { _id: connectionId } : {}), workspace: { $exists: false } }).select('+credentials').lean();
    }
    if (!record) return null;
    if (workspace && record.workspace && String(record.workspace) !== String(workspace)) return null;
    if (workspace && !(await WorkspaceMembership.exists({ workspace, user, status: 'active' }))) return null;
    return record;
  }

  async function start(user, workspace) {
    const state = nonce();
    const browser = nonce();
    const now = Date.now();
    const pending = { stateHash: digest(state), browserHash: digest(browser), expiresAt: new Date(now + STATE_TTL_MS) };
    try {
      await GoogleConnection.updateOne({
        user, ...(workspace ? { workspace } : {}), credentials: { $exists: false }, disconnectPending: { $ne: true }, ...available(now),
      }, { $set: { pending } }, { upsert: true });
    } catch (error) {
      if (error.code === 11000) return null;
      throw error;
    }
    return { browser, authorizationUrl: google.authorizeUrl(state, digest(verifierFor(state, browser))) };
  }

  async function callback({ state, browser, code, error }) {
    if (!isNonce(state) || !isNonce(browser)) return { result: 'invalid_state' };

    const claimed = await claim({
      'pending.stateHash': digest(state),
      'pending.browserHash': digest(browser),
      'pending.expiresAt': { $gt: new Date() },
    }, { $unset: { pending: 1 } });
    if (!claimed) return { result: 'invalid_state' };

    const { connection, lock } = claimed;
    const consumed = (result) => ({ result, consumed: true });
    try {
      if (error === 'access_denied') return consumed('cancelled');
      if (error !== undefined || !hasToken(code)) return consumed('authorization_failed');
      if (!await User.exists({ _id: connection.user, isActive: true })) return consumed('account_unavailable');
      if (connection.workspace && !await WorkspaceMembership.exists({ workspace: connection.workspace, user: connection.user, status: 'active' })) return consumed('workspace_unavailable');

      let tokens;
      try {
        tokens = await google.exchange(code, verifierFor(state, browser));
      } catch {
        return consumed('exchange_failed');
      }

      if (!hasToken(tokens?.refresh_token)) return consumed('missing_refresh_token');
      if (!hasScope(tokens.scope)) return consumed('permission_required');
      const expiresAt = accessExpiry(tokens);
      if (!expiresAt) return consumed('exchange_failed');

      await updateClaimed(lock, {
        $set: {
          credentials: {
            access: encryptToken(tokens.access_token, encryptionKey, tokenContext(connection.user, 'access')),
            refresh: encryptToken(tokens.refresh_token, encryptionKey, tokenContext(connection.user, 'refresh')),
            expiresAt,
            refreshExpiresAt: refreshExpiry(tokens),
            scopes: typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/).filter(Boolean) : [],
          },
          connectedAt: new Date(),
        },
        $unset: { reconnectRequired: 1 },
      });
      return consumed('connected');
    } finally {
      await release(lock);
    }
  }

  function needsRefresh({ credentials }) {
    const now = Date.now();
    return credentials.expiresAt.getTime() <= now + refreshWindow ||
      credentials.refreshExpiresAt?.getTime() <= now;
  }

  async function readConnection(user, rejectedAccess, workspace, connectionId) {
    const record = await resolve(user, workspace, connectionId);
    const shouldRefresh = (connection) => needsRefresh(connection) || connection.credentials.access === rejectedAccess;
    if (!record?.credentials || record.disconnectPending || !shouldRefresh(record)) return record ?? undefined;

    const claimed = await claim({ user, ...(workspace ? { workspace } : {}), ...(connectionId ? { _id: connectionId } : {}), credentials: { $exists: true }, disconnectPending: { $ne: true } });
    if (!claimed) return null;

    const { connection, lock } = claimed;
    const { credentials } = connection;
    try {
      if (!shouldRefresh(connection)) return connection;
      if (credentials.refreshExpiresAt?.getTime() <= Date.now()) return await requireReauthorization(lock);

      const context = tokenContext(user, 'refresh');
      const currentRefreshToken = decryptToken(credentials.refresh, encryptionKey, context);
      let tokens;
      try {
        tokens = await google.refresh(currentRefreshToken);
      } catch (error) {
        if (googleError(error) === 'invalid_grant') return await requireReauthorization(lock);
        return refreshUnavailable;
      }

      if (tokens?.scope !== undefined && !hasScope(tokens.scope)) return await requireReauthorization(lock);
      const expiresAt = tokens && accessExpiry(tokens);
      if (!expiresAt) return refreshUnavailable;

      const rotated = hasToken(tokens.refresh_token) && tokens.refresh_token !== currentRefreshToken;
      const updated = {
        access: encryptToken(tokens.access_token, encryptionKey, tokenContext(user, 'access')),
        refresh: rotated ? encryptToken(tokens.refresh_token, encryptionKey, context) : credentials.refresh,
        expiresAt,
        refreshExpiresAt: refreshExpiry(tokens) ?? (rotated ? undefined : credentials.refreshExpiresAt),
        scopes: typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/).filter(Boolean) : credentials.scopes,
      };
      await updateClaimed(lock, { $set: { credentials: updated } });
      return { ...connection, credentials: updated };
    } finally {
      await release(lock);
    }
  }

  async function status(user, options = {}) {
    const connection = await readConnection(user, undefined, options.workspace, options.connectionId);
    return connection === null ? null : publicStatus(connection);
  }

  async function withAccessToken(user, operation, options = {}) {
    let rejectedAccess;
    for (let attempt = 0; attempt < 2; attempt++) {
      const connection = await readConnection(user, rejectedAccess, options.workspace, options.connectionId);
      if (connection === null) return { connectionStatus: 'busy' };
      const state = publicStatus(connection);
      if (!state.connected) return { connectionStatus: state.status };
      if (options.requiredScope && !connection.credentials.scopes?.includes(options.requiredScope)) return { connectionStatus: 'reauthorization_required' };

      const encryptedAccess = connection.credentials.access;
      const access = decryptToken(encryptedAccess, encryptionKey, tokenContext(user, 'access'));
      try {
        return { data: await operation(access) };
      } catch (error) {
        const httpStatus = error?.response?.status;
        const providerError = error?.response?.data?.error ?? error?.response?.data?.errors?.[0];
        const safeMessage = String(error?.message ?? 'provider request failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 240);
        console.warn('Google provider request failed', {
          errorName: error?.name,
          errorMessage: safeMessage,
          httpStatus: Number.isFinite(Number(httpStatus)) ? Number(httpStatus) : undefined,
          providerCode: providerError?.status ?? providerError?.reason ?? providerError?.code ?? error?.code,
        });
        const missingScope = httpStatus === 403 && error.response?.data?.error?.details
          ?.some?.((item) => item?.reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT');
        if (httpStatus === 401 && attempt === 0) {
          rejectedAccess = encryptedAccess;
          continue;
        }
        if (httpStatus !== 401 && !missingScope) return { providerError: error };
        // A late response must never clear a newer connection or interrupt a disconnect.
        await GoogleConnection.updateOne({
          user, 'credentials.access': encryptedAccess, disconnectPending: { $ne: true }, ...available(Date.now()),
        }, { $set: { reconnectRequired: true }, $unset: { credentials: 1, connectedAt: 1 } });
        return { connectionStatus: 'reauthorization_required' };
      }
    }
  }

  async function disconnect(user, options = {}) {
    const resolved = await resolve(user, options.workspace, options.connectionId);
    if (!resolved) return 'disconnected';
    const claimed = await claim({ user, _id: resolved._id }, { $set: { disconnectPending: true }, $unset: { pending: 1 } });
    if (!claimed) return 'busy';

    const { connection, lock } = claimed;
    try {
      if (connection.credentials) {
        const refreshToken = decryptToken(connection.credentials.refresh, encryptionKey, tokenContext(user, 'refresh'));
        try {
          await google.revoke(refreshToken);
        } catch (error) {
          if (!['invalid_token', 'invalid_grant'].includes(googleError(error))) return 'revocation_failed';
        }
      }
      const { deletedCount } = await GoogleConnection.deleteOne(lock);
      return deletedCount === 1 ? 'disconnected' : 'busy';
    } finally {
      await release(lock);
    }
  }

  return { start, callback, status, disconnect, withAccessToken, resolve };
}
