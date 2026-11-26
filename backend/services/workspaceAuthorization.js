import mongoose from 'mongoose';
import Business from '../models/Business.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';

export async function getWorkspaceAccess(workspaceId, userId) {
  if (!mongoose.isObjectIdOrHexString(workspaceId)) return null;
  const business = await Business.findById(workspaceId).select('businessName owner').lean();
  if (!business) return null;
  if (String(business.owner) === String(userId)) return { workspace: business, role: 'business_owner' };
  const membership = await WorkspaceMembership.findOne({ workspace: workspaceId, user: userId, status: 'active' }).lean();
  return membership ? { workspace: business, role: membership.role } : null;
}

export function requireWorkspaceAccess({ ownerOnly = false, getWorkspaceId = (req) => req.params.workspaceId } = {}) {
  return async (req, res, next) => {
    let workspaceId = getWorkspaceId(req);
    if (!workspaceId && req.user?._id) {
      const owned = await Business.findOne({ owner: req.user._id }).select('_id').sort('createdAt').lean();
      workspaceId = owned?._id;
      if (workspaceId) req.user.activeWorkspace = workspaceId;
    }
    const access = await getWorkspaceAccess(workspaceId, req.user?._id);
    if (!access) return res.status(404).json({ error: 'Workspace not found.' });
    if (ownerOnly && access.role !== 'business_owner') return res.status(403).json({ error: 'Workspace owner access is required.' });
    req.workspace = { ...access.workspace, role: access.role };
    next();
  };
}
