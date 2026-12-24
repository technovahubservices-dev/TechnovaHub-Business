import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import GoogleConnection from '../models/GoogleConnection.js';
import { createGoogleDriveMediaService } from '../services/googleDriveMediaService.js';

function fail(res, error, requestId) {
  const status = Number.isInteger(error?.status) ? error.status : 502;
  const safe = status >= 400 && status < 500 ? error.message : 'Google Drive media request failed.';
  return res.status(status).json({ error: safe, code: error?.code || 'mcp_media_failed', ...(requestId ? { requestId: String(requestId) } : {}) });
}

export function createMcpMediaController({ connectionService, mediaService, connectionModel = GoogleConnection }) {
  const service = mediaService || (connectionService ? createGoogleDriveMediaService({ connectionService }) : null);
  return {
    session: (_req, res) => res.json({ authenticated: true }),
    uploadSingle: async (req, res) => {
      const file = req.file;
      const requestId = req.id || randomUUID();
      try {
        if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' });
        const workspaceId = req.mcp.workspaceId;
        const connections = await connectionModel.find({ user: req.mcp.user._id, workspace: workspaceId, disconnectPending: { $ne: true }, reconnectRequired: { $ne: true }, credentials: { $exists: true } }).select('_id').lean();
        if (connections.length !== 1) throw Object.assign(new Error(connections.length ? 'More than one Google Drive connection is available for this workspace.' : 'Connect Google Drive to this workspace before uploading.'), { status: 409, code: connections.length ? 'drive_connection_ambiguous' : 'drive_connection_missing' });
        const result = await service.uploadSingle({ file, requestId, userId: req.mcp.user._id, workspaceId, connectionId: connections[0]._id });
        return res.status(201).json(result);
      } catch (error) {
        return fail(res, error, requestId);
      } finally {
        if (file?.path) await fs.unlink(file.path).catch(() => {});
      }
    },
  };
}
