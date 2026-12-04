import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';

/** Resolve a complete, workspace-owned Google Post target. */
export async function inspectGooglePostScope({ workspace, googleConnection, accountId, locationId }) {
  if (!workspace || !googleConnection || !accountId || !locationId) return null;
  const [connection, link] = await Promise.all([
    GoogleConnection.findOne({ _id: googleConnection, workspace }).select('_id workspace user credentials reconnectRequired disconnectPending').lean(),
    GoogleLocationLink.findOne({
      workspace,
      googleConnection,
      accountResource: `accounts/${accountId}`,
      locationResource: `accounts/${accountId}/locations/${locationId}`,
      status: 'linked',
    }).select('_id workspace googleConnection accountResource locationResource').lean(),
  ]);
  if (!connection) return { scope: null, reasonCode: 'connection_not_found' };
  if (!link) {
    const locationLink = await GoogleLocationLink.findOne({ workspace, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('googleConnection').lean();
    return { scope: null, reasonCode: locationLink ? 'connection_location_mismatch' : 'location_not_linked' };
  }
  return { scope: { workspace, googleConnection, accountId: String(accountId), locationId: String(locationId), connection, link }, reasonCode: null };
}

export async function resolveGooglePostScope(values) {
  const result = await inspectGooglePostScope(values);
  return result?.scope ?? null;
}
