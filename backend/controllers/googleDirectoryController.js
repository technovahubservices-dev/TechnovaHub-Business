import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';
import { ConnectionResolutionError, resolveWorkspaceConnection } from '../services/googleConnectionResolver.js';
import GoogleConnection from '../models/GoogleConnection.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import Business from '../models/Business.js';
import { hasLinkedGoogleLocation } from '../middleware/tenantMiddleware.js';
import { hasRequiredGoogleScopes } from '../services/googleConnectionService.js';

const connectionErrors = {
  busy: [409, 'A Google connection operation is in progress. Try again shortly.'],
  disconnected: [409, 'Connect your Google account to view your Business Profiles.'],
  disconnect_pending: [409, 'Finish disconnecting your Google account before continuing.'],
  reauthorization_required: [409, 'Reconnect your Google account to restore Business Profile access.'],
  refresh_unavailable: [502, 'Google could not refresh the connection. Try again shortly.'],
};

export function pagination(query, maximum) {
  const { pageSize, pageToken } = query;
  if (pageSize !== undefined && (typeof pageSize !== 'string' || !/^\d+$/.test(pageSize) || Number(pageSize) < 1 || Number(pageSize) > maximum)) return null;
  if (pageToken !== undefined && (typeof pageToken !== 'string' || !pageToken.trim() || pageToken.length > 4096)) return null;
  return { pageSize: pageSize === undefined ? 20 : Number(pageSize), pageToken };
}

export function isGoogleId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) && id !== '-';
}

export function sendConnectionError(res, code) {
  const [status, error] = connectionErrors[code];
  return res.status(status).json({ error, code });
}

function addressLabel(address) {
  if (!address) return null;
  return [
    ...(address.addressLines ?? []), address.sublocality, address.locality,
    [address.administrativeArea, address.postalCode].filter(Boolean).join(' '), address.regionCode,
  ].filter(Boolean).join(', ') || null;
}

export function normalizeLocationPhoneNumbers(location) {
  if (!location || typeof location !== 'object' || Array.isArray(location)) return location;
  const phoneNumbers = location.phoneNumbers;
  if (!phoneNumbers || typeof phoneNumbers !== 'object' || Array.isArray(phoneNumbers)) return location;
  if (typeof phoneNumbers.primaryPhone !== 'string' || !phoneNumbers.primaryPhone.trim()) return location;
  if (Object.prototype.hasOwnProperty.call(phoneNumbers, 'additionalPhones')) return location;
  return { ...location, phoneNumbers: { ...phoneNumbers, additionalPhones: [] } };
}

function upstreamError(res, error, pageToken) {
  const status = error?.response?.status;
  if (status === 403) {
    const disabled = error.response?.data?.error?.details?.some?.((item) => item?.reason === 'SERVICE_DISABLED');
    return res.status(403).json({ error: disabled
      ? 'The Google Business Profile API is disabled for this Google Cloud project.'
      : 'Google denied Business Profile access. Check account permissions and Google Cloud project access.' });
  }
  if (status === 429) return res.status(429).json({ error: 'Google Business Profile rate limit reached. Try again later.' });
  if (status === 400 && pageToken) return res.status(400).json({ error: 'Google rejected this page token. Reload the directory from the first page.' });
  return res.status(502).json({ error: 'Google Business Profile data is temporarily unavailable. Try again shortly.' });
}

export function createGoogleDirectoryController(connection, profile = googleBusinessProfileClient) {
  async function connections(req, res) {
    const workspace = req.user.activeWorkspace;
    if (!workspace) return res.status(409).json({ error: 'Select an active workspace first.', code: 'workspace_required' });
    const member = await WorkspaceMembership.exists({ workspace, user: req.user._id, status: 'active' }) || await Business.exists({ _id: workspace, owner: req.user._id });
    if (!member) return res.status(403).json({ error: 'You are not an active member of this workspace.' });
    const rows = await GoogleConnection.find({ workspace }).select('+credentials _id connectedAt reconnectRequired disconnectPending').lean();
    return res.json({ connections: rows.map((row) => ({ connectionId: String(row._id), status: row.disconnectPending ? 'disconnect_pending' : row.reconnectRequired || !row.credentials || !hasRequiredGoogleScopes(row.credentials.scopes) ? 'reauthorization_required' : 'connected', connectedAt: row.connectedAt ?? null })) });
  }
  function list(resource, maximum, project) {
    return async (req, res) => {
      let selected;
      try { selected = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId: req.user.activeWorkspace, connectionId: req.query.connectionId }); }
      catch (error) { if (error instanceof ConnectionResolutionError) return res.status(error.status).json({ error: error.message, code: error.code }); throw error; }
      const page = pagination(req.query, maximum);
      if (!page) return res.status(400).json({ error: `Use a page size from 1 to ${maximum} and a valid page token.` });
      const accountId = resource === 'locations' ? req.query.accountId : undefined;
      if (accountId !== undefined && !isGoogleId(accountId)) return res.status(400).json({ error: 'Choose a valid Google account.' });

      const result = await connection.withAccessToken(req.user._id, (access) => accountId === undefined
        ? profile[resource](access, page) : profile[resource](access, page, accountId), { workspace: selected.workspaceId, connectionId: selected.connectionId });
      if (result.connectionStatus) return sendConnectionError(res, result.connectionStatus);
      if ('providerError' in result) return upstreamError(res, result.providerError, page.pageToken);

      const payload = result.data;
      return res.json({
        [resource]: (payload[resource] ?? []).filter((item) => item.name).map(project),
        nextPageToken: payload.nextPageToken || null,
        ...(selected.connectionId ? { connectionId: selected.connectionId } : {}),
      });
    };
  }

  async function location(req, res) {
    if (!isGoogleId(req.params.accountId) || !isGoogleId(req.params.locationId)) return res.status(400).json({ error: 'Choose a valid Google account and location.' });
    let selected;
    try { selected = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId: req.tenant?.businessId, connectionId: req.query.connectionId }); }
    catch (error) { if (error instanceof ConnectionResolutionError) return res.status(error.status).json({ error: error.message, code: error.code }); throw error; }
    if (!await hasLinkedGoogleLocation(req.tenant?.businessId, req.user._id, req.params.accountId, req.params.locationId)) return res.status(409).json({ error: 'The selected Google location is not linked to this business.', code: 'location_not_linked' });
    try {
      const result = await connection.withAccessToken(req.user._id, (access) => profile.location(access, req.params.locationId), { workspace: selected.workspaceId, connectionId: selected.connectionId });
      if (result?.connectionStatus) return sendConnectionError(res, result.connectionStatus);
      if (result?.providerError) return upstreamError(res, result.providerError);
      const location = normalizeLocationPhoneNumbers(result?.data);
      const phoneNumbers = location?.phoneNumbers;
      console.info('Google profile phone metadata', {
        hasPhoneNumbers: Boolean(phoneNumbers),
        hasPrimaryPhone: typeof phoneNumbers?.primaryPhone === 'string',
        hasAdditionalPhones: Array.isArray(phoneNumbers?.additionalPhones),
        additionalPhoneCount: Array.isArray(phoneNumbers?.additionalPhones) ? phoneNumbers.additionalPhones.length : undefined,
      });
      return res.json({ location, connectionId: selected.connectionId });
    } catch (error) {
      return upstreamError(res, error);
    }
  }

  return {
    connections,
    accounts: list('accounts', 20, (account) => ({ id: account.name, name: account.accountName || null })),
    locations: list('locations', 100, (location) => ({
      id: location.name, name: location.title || null, address: addressLabel(location.storefrontAddress),
    })),
    location,
  };
}
