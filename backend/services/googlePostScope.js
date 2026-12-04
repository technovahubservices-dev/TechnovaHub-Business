import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';

/** Resolve a complete, workspace-owned Google Post target. */
export async function resolveGooglePostScope({ workspace, googleConnection, accountId, locationId }) {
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
  if (!connection || !link) return null;
  return { workspace, googleConnection, accountId: String(accountId), locationId: String(locationId), connection, link };
}
