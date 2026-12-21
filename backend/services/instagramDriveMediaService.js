import GoogleConnection from '../models/GoogleConnection.js';
import MediaAsset from '../models/MediaAsset.js';
import { createGoogleDriveMediaAssetService } from './googleDriveMediaAssetService.js';

export function createInstagramDriveMediaService({ connectionService, connectionModel = GoogleConnection, assetModel = MediaAsset, driveFactory, now } = {}) {
  if (!connectionService?.withAccessToken) throw new Error('Google connection service is required for Instagram Drive media.');
  const driveMedia = createGoogleDriveMediaAssetService({ connectionService, connectionModel, assetModel, driveFactory, now });
  const normalizeDriveError = (error) => {
    if (error?.code === 'drive_scope_required') error.safeMessage = 'Reconnect Google Drive before using Instagram media.';
    return error;
  };

  async function selectedConnection({ workspaceId, connectionId, userId }) {
    if (!workspaceId || !connectionId || !userId) throw Object.assign(new Error('Select a Google Drive connection for Instagram media.'), { code: 'drive_connection_required', status: 400 });
    const connection = await connectionModel.findOne({ _id: connectionId, workspace: workspaceId }).select('_id user').lean();
    if (!connection) throw Object.assign(new Error('The selected Google Drive connection is not available in this workspace.'), { code: 'drive_connection_not_found', status: 403 });
    if (String(connection.user) !== String(userId)) throw Object.assign(new Error('The selected Google Drive connection is not owned by the authenticated user.'), { code: 'drive_connection_not_owned', status: 403 });
    return connection;
  }

  async function upload({ workspaceId, connectionId, userId, ...file }) {
    await selectedConnection({ workspaceId, connectionId, userId });
    try { return await driveMedia.uploadForWorkspace({ workspaceId, connectionId, userId, ...file }); }
    catch (error) { throw normalizeDriveError(error); }
  }

  async function refreshForPublication({ workspaceId, assetId, googleConnectionId, driveFileId }) {
    const asset = await assetModel.findOne({ _id: assetId, workspace: workspaceId, status: 'ready' }).select('_id workspace googleConnection driveFileId').lean();
    if (!asset?.googleConnection || !asset.driveFileId) throw Object.assign(new Error('The Instagram publication does not reference a Google Drive image.'), { code: 'drive_asset_required', status: 409 });
    if (googleConnectionId && String(asset.googleConnection) !== String(googleConnectionId)) throw Object.assign(new Error('The Instagram image is not linked to the publication Google Drive connection.'), { code: 'drive_asset_scope_mismatch', status: 409 });
    if (driveFileId && String(asset.driveFileId) !== String(driveFileId)) throw Object.assign(new Error('The Instagram image Drive file does not match the publication record.'), { code: 'drive_asset_scope_mismatch', status: 409 });
    try { return await driveMedia.refreshPublicUrl({ assetId, workspaceId }); }
    catch (error) { throw normalizeDriveError(error); }
  }

  return { upload, refreshForPublication, selectedConnection };
}
