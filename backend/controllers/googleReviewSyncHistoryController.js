import mongoose from 'mongoose';
import ReviewSyncHistory from '../models/ReviewSyncHistory.js';
import { ConnectionResolutionError, resolveWorkspaceConnection } from '../services/googleConnectionResolver.js';

export function createGoogleReviewSyncHistoryController() {
  async function resolveTarget(req, res) {
    const workspace = req.tenant?.businessId ?? req.user.activeWorkspace;
    const raw = typeof req.query.connectionId === 'string' ? req.query.connectionId.trim() : '';
    try {
      const selected = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId: workspace, connectionId: raw || undefined });
      return { workspace, connectionId: selected.connectionId };
    } catch (error) {
      if (error instanceof ConnectionResolutionError) { res.status(error.status).json({ error: error.message, code: error.code }); return null; }
      throw error;
    }
  }
  return {
    history: async (req, res) => {
      const target = await resolveTarget(req, res); if (!target) return;
      const filter = { workspace: target.workspace, googleConnection: target.connectionId };
      if (req.query.locationId?.trim()) filter.locationId = req.query.locationId.trim();
      const rows = await ReviewSyncHistory.find(filter).sort('-createdAt').limit(50).lean();
      return res.json({ history: rows });
    },
    status: async (req, res) => {
      const target = await resolveTarget(req, res); if (!target) return;
      if (!mongoose.isObjectIdOrHexString(target.workspace) || !req.query.locationId?.trim()) return res.status(400).json({ error: 'A valid location is required.' });
      const row = await ReviewSyncHistory.findOne({ workspace: target.workspace, locationId: req.query.locationId.trim(), googleConnection: target.connectionId }).sort('-createdAt').lean();
      return res.json({ history: row ?? null });
    },
  };
}
