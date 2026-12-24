import mongoose from 'mongoose';
import Business from '../models/Business.js';
import { USER_ROLES } from '../models/User.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleConnection from '../models/GoogleConnection.js';

export function businessMembershipFilter(userId) {
  return { $or: [
    { owner: userId },
    { members: { $elemMatch: { user: userId, role: { $in: [USER_ROLES.TEAM_MEMBER, USER_ROLES.ADMINISTRATOR, USER_ROLES.MANAGER, USER_ROLES.STAFF] } } } },
  ] };
}

export async function defaultWorkspaceId(userId) {
  const owned = await Business.findOne({ owner: userId }).select('_id').sort({ createdAt: 1 }).lean();
  if (owned?._id) return owned._id;
  const membership = await WorkspaceMembership.findOne({ user: userId, status: 'active' }).select('workspace').sort({ createdAt: 1 }).lean();
  return membership?.workspace || null;
}

export function locationAllowed(access, locationId) {
  if (!access) return false;
  if (!locationId || access?.role === USER_ROLES.BUSINESS_OWNER) return true;
  return access.locationIds === undefined || (Array.isArray(access.locationIds) && (access.locationIds.length === 0 || access.locationIds.includes(String(locationId))));
}

export async function hasLinkedGoogleLocation(businessId, userId, accountId, locationId) {
  if (mongoose.connection.readyState === 1) {
    const linked = await GoogleLocationLink.findOne({ workspace: businessId, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('googleConnection').lean();
    if (linked && await GoogleConnection.exists({ _id: linked.googleConnection, workspace: businessId })) {
      const business = await Business.findById(businessId).select('owner members').lean();
      if (business?.owner?.equals?.(userId)) return true;
      let membership = await WorkspaceMembership.findOne({ workspace: businessId, user: userId, status: 'active' }).select('role locationIds').lean();
      if (!membership) membership = (business?.members || []).find((entry) => String(entry.user) === String(userId) && [USER_ROLES.TEAM_MEMBER, USER_ROLES.ADMINISTRATOR, USER_ROLES.MANAGER, USER_ROLES.STAFF].includes(entry.role));
      if (!membership) return false;
      return locationAllowed({ ...membership, role: membership?.role }, locationId);
    }
    return false;
  }
  return Business.exists({
    _id: businessId,
    ...businessMembershipFilter(userId),
    googlePostTargets: { $elemMatch: { accountId, locationId } },
  });
}

// Mount after requireAuth.
export function requireTenantAccess({ ownerOnly = false, getBusinessId = (req) => req.params.businessId } = {}) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'Authentication required.' });
    }

    const businessId = getBusinessId(req);
    if (!mongoose.isObjectIdOrHexString(businessId)) {
      return res.status(400).json({ error: 'A valid business ID is required.' });
    }

    const userId = req.user._id;
    let business = mongoose.connection.readyState === 1
      ? await Business.findById(businessId).select('owner members').lean()
      : await Business.findOne({ _id: businessId, ...businessMembershipFilter(userId) }).select('owner').lean();
    // Some legacy persistence adapters only understand the original
    // team_member predicate. Retain that read-only compatibility fallback;
    // the connected MongoDB path above enforces all supported roles.
    if (!business && mongoose.connection.readyState !== 1) {
      business = await Business.findOne({
        _id: businessId,
        $or: [{ owner: userId }, { members: { $elemMatch: { user: userId, role: USER_ROLES.TEAM_MEMBER } } }],
      }).select('owner').lean();
    }
    if (!business) {
      return res.status(404).json({ error: 'Business not found.' });
    }

    const isOwner = business.owner.equals(userId);
    let membership = null;
    if (!isOwner && mongoose.connection.readyState === 1) {
      membership = await WorkspaceMembership.findOne({ workspace: business._id, user: userId, status: 'active' }).select('role locationIds').lean();
      // Older workspaces stored memberships directly on Business.members. Keep
      // those records valid while enforcing the same role/location checks.
      if (!membership) {
        const legacyMember = (business.members || []).find((entry) =>
          String(entry.user) === String(userId) &&
          [USER_ROLES.TEAM_MEMBER, USER_ROLES.ADMINISTRATOR, USER_ROLES.MANAGER, USER_ROLES.STAFF].includes(entry.role),
        );
        if (legacyMember) membership = { role: legacyMember.role, locationIds: legacyMember.locationIds || [] };
      }
    }
    if (!isOwner && mongoose.connection.readyState === 1 && !membership) {
      return res.status(404).json({ error: 'Business not found.' });
    }
    if (ownerOnly && !isOwner) {
      return res.status(403).json({ error: 'Business owner access is required.' });
    }

    const locationId = req.params.locationId || req.query?.locationId || req.body?.locationId;
    const access = { role: isOwner ? USER_ROLES.BUSINESS_OWNER : membership?.role || USER_ROLES.TEAM_MEMBER, locationIds: isOwner ? [] : membership?.locationIds || [] };
    if (!locationAllowed(access, locationId)) return res.status(403).json({ error: 'You do not have access to this Google location.', code: 'location_access_denied' });
    req.tenant = { businessId: business._id, role: access.role };
    return next();
  };
}
