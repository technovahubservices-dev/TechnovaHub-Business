import mongoose from 'mongoose';
import BusinessCatalogItem from '../models/BusinessCatalogItem.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { resolveWorkspaceConnection, ConnectionResolutionError } from '../services/googleConnectionResolver.js';
import { hasLocationAccess } from '../services/workspaceAuthorization.js';
import { syncServiceToGoogleLocation } from '../services/googleServiceCatalogSyncService.js';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';

const kinds = new Set(['PRODUCT', 'SERVICE']);
const validId = (value) => mongoose.isObjectIdOrHexString(value);
const url = (value) => !value || (typeof value === 'string' && /^https:\/\//i.test(value) && value.length <= 2048);

function input(body, partial = false) {
  const output = {};
  if (!partial || body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120) return null;
    output.name = body.name.trim();
  }
  if (!partial || body.kind !== undefined) {
    if (!kinds.has(body.kind)) return null;
    output.kind = body.kind;
  }
  for (const field of ['category', 'description', 'currency']) if (body[field] !== undefined) {
    if (typeof body[field] !== 'string' || body[field].length > (field === 'description' ? 1000 : field === 'category' ? 80 : 3)) return null;
    output[field] = body[field].trim();
  }
  if (body.price !== undefined) { if (body.price !== null && (!Number.isFinite(Number(body.price)) || Number(body.price) < 0)) return null; output.price = body.price === null ? null : Number(body.price); }
  for (const field of ['imageUrl', 'bookingUrl']) if (body[field] !== undefined) { if (!url(body[field])) return null; output[field] = body[field] || ''; }
  if (body.active !== undefined) { if (typeof body.active !== 'boolean') return null; output.active = body.active; }
  return output;
}

export function createBusinessCatalogController(model = BusinessCatalogItem, dependencies = {}) {
  const profileClient = dependencies.profileClient || googleBusinessProfileClient;
  const connectionService = dependencies.connectionService;
  const workspace = (req) => req.workspace.workspace._id;
  return {
    list: async (req, res) => {
      const kind = req.query.kind ? String(req.query.kind).toUpperCase() : null;
      if (kind && !kinds.has(kind)) return res.status(400).json({ error: 'Choose PRODUCT or SERVICE.' });
      const filter = { workspace: workspace(req), ...(kind ? { kind } : {}) };
      return res.json({ items: await model.find(filter).sort({ updatedAt: -1 }).lean(), source: 'INTERNAL' });
    },
    create: async (req, res) => {
      const data = input(req.body || {});
      if (!data) return res.status(400).json({ error: 'Provide a valid catalogue item.' });
      const item = await model.create({ ...data, workspace: workspace(req), createdBy: req.user._id, updatedBy: req.user._id });
      return res.status(201).json({ item });
    },
    update: async (req, res) => {
      if (!validId(req.params.id)) return res.status(400).json({ error: 'Invalid catalogue item ID.' });
      const data = input(req.body || {}, true);
      if (!data) return res.status(400).json({ error: 'Provide valid catalogue fields.' });
      const item = await model.findOneAndUpdate({ _id: req.params.id, workspace: workspace(req) }, { ...data, updatedBy: req.user._id }, { new: true, runValidators: true }).lean();
      return item ? res.json({ item }) : res.status(404).json({ error: 'Catalogue item not found.' });
    },
    remove: async (req, res) => {
      if (!validId(req.params.id)) return res.status(400).json({ error: 'Invalid catalogue item ID.' });
      const result = await model.deleteOne({ _id: req.params.id, workspace: workspace(req) });
      return result.deletedCount ? res.status(204).end() : res.status(404).json({ error: 'Catalogue item not found.' });
    },
    googleLocations: async (req, res) => {
      const links = await GoogleLocationLink.find({ workspace: workspace(req), status: 'linked' }).select('googleConnection accountResource locationResource displayName address').lean();
      return res.json({ locations: links.map((link) => ({ connectionId: String(link.googleConnection), accountId: link.accountResource.replace(/^accounts\//, ''), locationId: link.locationResource.split('/').pop(), locationResource: link.locationResource, name: link.displayName || link.locationResource, address: link.address || null })).filter((location) => hasLocationAccess(req.workspace, location.locationId)) });
    },
    syncGoogle: async (req, res) => {
      if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ error: 'Invalid catalogue item ID.' });
      const item = await model.findOne({ _id: req.params.id, workspace: workspace(req), kind: 'SERVICE' }).lean();
      if (!item) return res.status(404).json({ error: 'Internal service not found.' });
      const locations = Array.isArray(req.body?.locations) ? req.body.locations : [];
      if (!locations.length || locations.length > 20) return res.status(400).json({ error: 'Select one or more connected Google locations.' });
      const results = [];
      if (!connectionService) return res.json({ itemId: String(item._id), results: locations.map((selected) => ({ status: 'NOT_CONNECTED', locationId: String(selected?.locationId || ''), error: 'google_not_configured' })) });
      for (const selected of locations) {
        const locationId = String(selected?.locationId || '');
        const connectionId = String(selected?.connectionId || '');
        const link = await GoogleLocationLink.findOne({ workspace: workspace(req), googleConnection: connectionId, locationResource: `accounts/${String(selected?.accountId || '')}/locations/${locationId}`, status: 'linked' }).lean();
        if (!link) { results.push({ status: 'NOT_CONNECTED', locationId }); continue; }
        if (!hasLocationAccess(req.workspace, locationId)) return res.status(403).json({ error: 'You do not have access to one of the selected Google locations.', code: 'location_access_denied' });
        let selectedConnection;
        try { selectedConnection = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId: workspace(req), connectionId }); }
        catch (error) { if (error instanceof ConnectionResolutionError) { results.push({ status: 'NOT_CONNECTED', locationId, error: error.code }); continue; } throw error; }
        const sync = await syncServiceToGoogleLocation({ service: item, locationId, connectionService: connectionService || dependencies.connection, profileClient, userId: req.user._id, workspaceId: workspace(req), link: { ...link, googleConnection: selectedConnection.connectionId }, logger: dependencies.logger });
        results.push(sync);
        await model.updateOne({ _id: item._id, workspace: workspace(req) }, { $pull: { googleSync: { locationResource: link.locationResource } } });
        await model.updateOne({ _id: item._id, workspace: workspace(req) }, { $push: { googleSync: { locationResource: link.locationResource, status: sync.status, syncedAt: sync.status === 'SYNCED' ? new Date() : undefined, error: sync.error } } });
      }
      return res.json({ itemId: String(item._id), results });
    },
  };
}
