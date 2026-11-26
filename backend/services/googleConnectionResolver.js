import mongoose from 'mongoose';
import GoogleConnection from '../models/GoogleConnection.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';

export class ConnectionResolutionError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}

export async function resolveWorkspaceConnection({ userId, workspaceId, connectionId }) {
  if (!workspaceId || mongoose.connection.readyState !== 1) return { legacy: true, workspaceId, connectionId };
  const member = await WorkspaceMembership.exists({ workspace: workspaceId, user: userId, status: 'active' });
  if (!member) throw new ConnectionResolutionError('workspace_access_denied', 'You are not an active member of this workspace.', 403);
  const filter = { workspace: workspaceId };
  if (connectionId) filter._id = connectionId;
  const connections = await GoogleConnection.find(filter).select('+credentials _id workspace user reconnectRequired disconnectPending connectedAt').lean();
  if (connectionId && !connections.length) throw new ConnectionResolutionError('connection_not_found', 'The selected Google connection is not available in this workspace.', 404);
  if (!connectionId && connections.length !== 1) {
    if (!connections.length) throw new ConnectionResolutionError('connection_required', 'Connect a Google account for this workspace first.', 409);
    throw new ConnectionResolutionError('connection_selection_required', 'Select a Google connection before continuing.', 409);
  }
  const connection = connections[0];
  if (String(connection.workspace) !== String(workspaceId)) throw new ConnectionResolutionError('connection_workspace_mismatch', 'The selected Google connection does not belong to this workspace.', 403);
  if (connection.disconnectPending) throw new ConnectionResolutionError('disconnect_pending', 'The selected Google connection is disconnecting.', 409);
  if (connection.reconnectRequired || !connection.credentials) throw new ConnectionResolutionError('reauthorization_required', 'Reconnect the selected Google account to continue.', 409);
  const safeConnection = { _id: connection._id, workspace: connection.workspace, user: connection.user, reconnectRequired: connection.reconnectRequired, disconnectPending: connection.disconnectPending, connectedAt: connection.connectedAt };
  return { legacy: false, workspaceId, connectionId: String(connection._id), connection: safeConnection };
}
