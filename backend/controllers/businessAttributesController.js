import BusinessAttributes from '../models/BusinessAttributes.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { resolveWorkspaceConnection, ConnectionResolutionError } from '../services/googleConnectionResolver.js';
import { hasLocationAccess } from '../services/workspaceAuthorization.js';
import { attributeMetadataShape, normalizeAttributeMetadata, syncGoogleAttributes } from '../services/googleAttributeSyncService.js';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';

const internalKeys = new Set(['accessibility', 'wheelchairAccess', 'parking', 'wifi', 'paymentMethods', 'delivery', 'takeaway', 'dineIn', 'outdoorSeating']);
const workspace = (req) => req.workspace.workspace._id;
const providerDetails = (error) => {
  const body = error?.response?.data?.error || error?.response?.data;
  return {
    status: Number(error?.response?.status || body?.code || 0) || null,
    code: body?.status || body?.reason || body?.code || error?.code || null,
    message: String(body?.message || error?.message || 'Google attribute metadata request failed.')
      .replace(/https?:\/\/[^\s]+/gi, '[endpoint]').replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]').replace(/\s+/g, ' ').slice(0, 300),
  };
};
const diagnosticRole = (role) => ['business_owner', 'administrator', 'admin'].includes(String(role));
const supportedMetadata = (items) => items.filter((item) => ['BOOL', 'BOOLEAN', 'ENUM', 'REPEATED_ENUM', 'STRING', 'URL', 'URI'].includes(String(item?.valueType || '').toUpperCase())).length;
const validValues = (values) => values && typeof values === 'object' && !Array.isArray(values) && Object.entries(values).length <= 100 && Object.entries(values).every(([key, value]) => {
  if (!(internalKeys.has(key) || /^attributes\/[A-Za-z0-9_.:-]+$/.test(key))) return false;
  if (typeof value === 'boolean') return true;
  if (typeof value === 'string') return value.length <= 500;
  return Array.isArray(value) && value.length <= 50 && value.every((entry) => typeof entry === 'string' && entry.length <= 200);
});

export function createBusinessAttributesController(model = BusinessAttributes, dependencies = {}) {
  const profileClient = dependencies.profileClient || googleBusinessProfileClient;
  const connectionService = dependencies.connectionService;
  const logger = dependencies.logger || console;
  const allowLocation = (req, res, locationId) => {
    if (!locationId || hasLocationAccess(req.workspace, String(locationId))) return true;
    res.status(403).json({ error: 'You do not have access to this Google location.', code: 'location_access_denied' });
    return false;
  };
  const links = async (req) => GoogleLocationLink.find({ workspace: workspace(req), status: 'linked' }).select('googleConnection accountResource locationResource displayName address').lean();
  const selectedLink = async (req, selected) => {
    const locationId = String(selected?.locationId || '');
    const connectionId = String(selected?.connectionId || '');
    const accountId = String(selected?.accountId || '');
    if (!locationId || !connectionId || !accountId || !hasLocationAccess(req.workspace, locationId)) return null;
    return GoogleLocationLink.findOne({ workspace: workspace(req), googleConnection: connectionId, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).lean();
  };
  return {
    get: async (req, res) => { const locationId = req.query.locationId || null; if (!allowLocation(req, res, locationId)) return; return res.json({ attributes: await model.findOne({ workspace: workspace(req), locationId }).lean() || { workspace: workspace(req), locationId, values: {}, source: 'INTERNAL' } }); },
    update: async (req, res) => {
      const values = req.body?.values || {};
      if (!validValues(values)) return res.status(400).json({ error: 'Provide valid internal attribute values.' });
      const locationId = req.body?.locationId || null;
      if (!allowLocation(req, res, locationId)) return;
      const item = await model.findOneAndUpdate({ workspace: workspace(req), locationId }, { workspace: workspace(req), locationId, values, updatedBy: req.user._id, source: 'INTERNAL' }, { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }).lean();
      return res.json({ attributes: item });
    },
    googleLocations: async (req, res) => {
      const linked = await links(req);
      const result = linked.map((link) => ({ connectionId: String(link.googleConnection), accountId: link.accountResource.replace(/^accounts\//, ''), locationId: link.locationResource.split('/').pop(), locationResource: link.locationResource, name: link.displayName || link.locationResource, address: link.address || null })).filter((location) => hasLocationAccess(req.workspace, location.locationId));
      logger.info?.('Google attribute locations resolved', { workspaceId: String(workspace(req)), linkedCount: linked.length, authorizedCount: result.length });
      return res.json({ locations: result });
    },
    google: async (req, res) => {
      const locationId = String(req.query.locationId || '');
      if (!locationId || !hasLocationAccess(req.workspace, locationId)) return res.status(403).json({ error: 'You do not have access to this Google location.', code: 'location_access_denied' });
      const link = (await links(req)).find((entry) => entry.locationResource.endsWith(`/locations/${locationId}`));
      if (!link || !connectionService) {
        logger.warn?.('Google attribute metadata request skipped', { locationId, reason: !link ? 'location_not_linked' : 'connection_unavailable' });
        return res.status(200).json({ status: 'NOT_CONNECTED', metadata: [], attributes: [] });
      }
      let selected;
      try { selected = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId: workspace(req), connectionId: String(link.googleConnection) }); }
      catch (error) { if (error instanceof ConnectionResolutionError) return res.status(200).json({ status: 'NOT_CONNECTED', metadata: [], attributes: [] }); throw error; }
      const locationResource = link.locationResource;
      const metadataRequest = { endpoint: 'https://mybusinessbusinessinformation.googleapis.com/v1/attributes', params: { parent: `locations/${locationId}`, pageSize: 200 } };
      logger.info?.('Google attribute metadata request', { locationResource, endpoint: metadataRequest.endpoint, params: metadataRequest.params });
      const result = await connectionService.withAccessToken(req.user._id, async (token) => ({ metadata: await profileClient.attributeMetadata(token, locationId), attributes: await profileClient.getAttributes(token, locationId) }), { workspace: selected.workspaceId, connectionId: selected.connectionId });
      if (result?.connectionStatus) return res.status(200).json({ status: 'NOT_CONNECTED', metadata: [], attributes: [] });
      if (result?.providerError) {
        const details = providerDetails(result.providerError);
        logger.warn?.('Google attribute metadata request failed', { locationResource, endpoint: metadataRequest.endpoint, params: metadataRequest.params, httpStatus: details.status, googleCode: details.code, googleMessage: details.message });
        const diagnostics = { locationResource, endpoint: metadataRequest.endpoint, httpStatus: details.status, googleCode: details.code, googleMessage: details.message, topLevelKeys: [], metadataPath: null, rawMetadataCount: 0, normalizedMetadataCount: 0, retainedSupportedAttributeCount: 0 };
        return res.status(502).json({ error: `Unable to load Google attribute metadata${details.status ? ` (${details.status}${details.code ? ` ${details.code}` : ''})` : ''}: ${details.message}`, code: 'google_attribute_metadata_failed', ...(diagnosticRole(req.workspace.role) ? { diagnostics } : {}) });
      }
      const rawMetadata = result.data?.metadata;
      const shape = attributeMetadataShape(rawMetadata);
      const metadata = normalizeAttributeMetadata(rawMetadata);
      const attributes = Array.isArray(result.data?.attributes) ? result.data.attributes : result.data?.attributes?.attributes || [];
      const diagnostics = { locationResource, endpoint: metadataRequest.endpoint, params: metadataRequest.params, httpStatus: 200, googleCode: null, googleMessage: null, ...shape, normalizedMetadataCount: metadata.length, retainedSupportedAttributeCount: supportedMetadata(metadata) };
      logger.info?.('Google attribute metadata response', { locationResource, endpoint: metadataRequest.endpoint, httpStatus: diagnostics.httpStatus, metadataPath: diagnostics.metadataPath, returned: diagnostics.rawMetadataCount, retained: diagnostics.normalizedMetadataCount, supported: diagnostics.retainedSupportedAttributeCount });
      return res.json({ status: metadata.length ? 'NOT_SYNCED' : 'EMPTY', metadata, attributes, ...(diagnosticRole(req.workspace.role) ? { diagnostics } : {}) });
    },
    syncGoogle: async (req, res) => {
      const locations = Array.isArray(req.body?.locations) ? req.body.locations : [];
      const values = req.body?.values || {};
      if (!validValues(values)) return res.status(400).json({ error: 'Provide valid attributes to synchronize.' });
      if (!locations.length || locations.length > 20) return res.status(400).json({ error: 'Select one or more connected Google locations.' });
      if (!connectionService) return res.json({ results: locations.map((item) => ({ status: 'NOT_CONNECTED', locationId: String(item?.locationId || '') })) });
      const results = [];
      for (const selected of locations) {
        const link = await selectedLink(req, selected);
        if (!link) { results.push({ status: 'NOT_CONNECTED', locationId: String(selected?.locationId || '') }); continue; }
        let selectedConnection;
        try { selectedConnection = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId: workspace(req), connectionId: String(link.googleConnection) }); }
        catch (error) { if (error instanceof ConnectionResolutionError) { results.push({ status: 'NOT_CONNECTED', locationId: String(selected.locationId), error: error.code }); continue; } throw error; }
        const result = await syncGoogleAttributes({ values, locationId: String(selected.locationId), link: { ...link, googleConnection: selectedConnection.connectionId }, workspaceId: workspace(req), userId: req.user._id, connectionService, profileClient, logger: dependencies.logger });
        results.push(result);
        await model.updateOne({ workspace: workspace(req), locationId: String(selected.locationId) }, { $set: { googleValues: result.googleValues || {}, googleSyncStatus: result.status, googleSyncError: result.error || null, googleSyncedAt: result.status === 'SYNCED' ? new Date() : null, source: result.status === 'SYNCED' ? 'GOOGLE_CONFIRMED' : 'INTERNAL', updatedBy: req.user._id }, $setOnInsert: { values: {} } }, { upsert: true });
      }
      return res.json({ results });
    },
  };
}
