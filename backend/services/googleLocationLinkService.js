import mongoose from 'mongoose';
import Business from '../models/Business.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { recordAudit } from './auditService.js';

const resources = (accountId, locationId) => ({ accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}` });

export function createGoogleLocationLinkService() {
  async function connectionFor(workspace, user, connectionId) {
    if (mongoose.connection.readyState !== 1) return null;
    return GoogleConnection.findOne({ workspace, user, ...(connectionId ? { _id: connectionId } : {}) }).select('_id workspace').lean();
  }
  async function link({ workspace, user, accountId, locationId, connectionId }) {
    const ids = resources(accountId, locationId);
    const connection = await connectionFor(workspace, user, connectionId);
    if (mongoose.connection.readyState === 1 && !connection) return { error: 'The Google connection does not belong to this workspace.', code: 'connection_workspace_mismatch', status: 409 };
    const legacy = await Business.updateOne({ _id: workspace, owner: user }, { $addToSet: { googlePostTargets: { accountId, locationId } } });
    if (!legacy.matchedCount) return { error: 'Workspace owner access is required.', status: 403 };
    try {
      if (mongoose.connection.readyState === 1) await GoogleLocationLink.updateOne({ workspace, locationResource: ids.locationResource }, { $set: { ...ids, googleConnection: connection._id, linkedBy: user, linkedAt: new Date(), status: 'linked', unlinkedAt: null } }, { upsert: true });
      if (mongoose.connection.readyState === 1) await recordAudit({ workspace, actor: user, action: 'google.location_linked', resourceType: 'google_location', resourceId: ids.locationResource });
      return { linked: true };
    } catch (error) {
      await Business.updateOne({ _id: workspace, owner: user }, { $pull: { googlePostTargets: { accountId, locationId } } });
      if (mongoose.connection.readyState === 1 && connection) await GoogleLocationLink.updateOne({ workspace, locationResource: ids.locationResource, googleConnection: connection._id }, { $set: { status: 'unlinked', unlinkedAt: new Date() } });
      throw error;
    }
  }
  async function unlink({ workspace, user, accountId, locationId }) {
    const ids = resources(accountId, locationId);
    const connection = await connectionFor(workspace, user);
    if (mongoose.connection.readyState === 1 && !connection) return { error: 'The Google connection does not belong to this workspace.', code: 'connection_workspace_mismatch', status: 409 };
    if (mongoose.connection.readyState === 1) await GoogleLocationLink.updateOne({ workspace, locationResource: ids.locationResource, googleConnection: connection._id }, { $set: { status: 'unlinked', unlinkedAt: new Date() } });
    await Business.updateOne({ _id: workspace, owner: user }, { $pull: { googlePostTargets: { accountId, locationId } } });
    if (mongoose.connection.readyState === 1) await recordAudit({ workspace, actor: user, action: 'google.location_unlinked', resourceType: 'google_location', resourceId: ids.locationResource });
    return { unlinked: true };
  }
  async function relink({ workspace, user, accountId, locationId, connectionId }) {
    if (!mongoose.connection.readyState) return { error: 'Database is unavailable.', code: 'database_unavailable', status: 503 };
    const owner = await Business.exists({ _id: workspace, owner: user });
    if (!owner) return { error: 'Workspace owner access is required.', status: 403 };
    const connection = await GoogleConnection.findOne({ _id: connectionId, workspace, user }).select('_id').lean();
    if (!connection) return { error: 'The selected Google connection does not belong to this workspace.', code: 'connection_workspace_mismatch', status: 409 };
    const ids = resources(accountId, locationId);
    const result = await GoogleLocationLink.updateOne({ workspace, ...ids, status: 'linked', googleConnection: { $ne: connection._id } }, { $set: { googleConnection: connection._id } });
    if (result.matchedCount !== 1) return { error: 'A single existing linked location is required before relinking.', code: 'location_link_missing_or_ambiguous', status: 409 };
    await recordAudit({ workspace, actor: user, action: 'google.location_relinked', resourceType: 'google_location', resourceId: ids.locationResource, metadata: { connectionId: String(connection._id) } });
    return { relinked: true, connectionId: String(connection._id) };
  }
  return { link, unlink, relink };
}
