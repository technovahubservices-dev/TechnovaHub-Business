import mongoose from 'mongoose';
import Business from '../models/Business.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';

export async function getWorkspaceAccess(workspaceId, userId) {
  if (!mongoose.isObjectIdOrHexString(workspaceId)) return null;
  const business = await Business.findById(workspaceId).select('businessName owner members').lean();
  if (!business) return null;
  if (String(business.owner) === String(userId)) return { workspace: business, role: 'business_owner' };
  let membership = await WorkspaceMembership.findOne({ workspace: workspaceId, user: userId, status: 'active' }).lean();
  if (!membership) {
    const legacy = (business.members || []).find((entry) => String(entry.user) === String(userId) &&
      ['team_member', 'administrator', 'manager', 'staff'].includes(entry.role));
    if (legacy) membership = legacy;
  }
  return membership ? { workspace: business, role: membership.role, locationIds: membership.locationIds || [] } : null;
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
    const locationId = req.params?.locationId || req.query?.locationId || req.body?.locationId;
    if (!hasLocationAccess(access, locationId)) return res.status(403).json({ error: 'You do not have access to this Google location.', code: 'location_access_denied' });
    req.workspace = { ...access.workspace, role: access.role, locationIds: access.locationIds || [] };
    next();
  };
}

export const workspaceRoleAtLeast = (role, required) => {
  const rank = { staff: 1, team_member: 1, manager: 2, administrator: 3, business_owner: 4 };
  return (rank[role] || 0) >= (rank[required] || 99);
};
export const hasLocationAccess = (access, locationId) => !locationId || access?.role === 'business_owner' || !Array.isArray(access?.locationIds) || access.locationIds.length === 0 || access.locationIds.includes(String(locationId));

export function requireWorkspaceRole(required, options = {}) {
  return async (req, res, next) => {
    const workspaceId = options.getWorkspaceId ? options.getWorkspaceId(req) : req.params.workspaceId;
    const access = await getWorkspaceAccess(workspaceId || req.user?.activeWorkspace, req.user?._id);
    if (!access || !workspaceRoleAtLeast(access.role, required)) return res.status(403).json({ error: `Workspace ${required} access is required.`, code: 'workspace_role_denied' });
    const locationId = req.params?.locationId || req.query?.locationId || req.body?.locationId;
    if (!hasLocationAccess(access, locationId)) return res.status(403).json({ error: 'You do not have access to this Google location.', code: 'location_access_denied' });
    req.workspace = { ...access.workspace, role: access.role, locationIds: access.locationIds || [] };
    next();
  };
}
