import mongoose from 'mongoose';
import Business from '../models/Business.js';
import { USER_ROLES } from '../models/User.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleConnection from '../models/GoogleConnection.js';

export function businessMembershipFilter(userId) {
  return { $or: [
    { owner: userId },
    { members: { $elemMatch: { user: userId, role: USER_ROLES.TEAM_MEMBER } } },
  ] };
}

export async function hasLinkedGoogleLocation(businessId, userId, accountId, locationId) {
  if (mongoose.connection.readyState === 1) {
    const linked = await GoogleLocationLink.findOne({ workspace: businessId, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('googleConnection').lean();
    if (linked && await GoogleConnection.exists({ _id: linked.googleConnection, workspace: businessId })) return Boolean(await WorkspaceMembership.exists({ workspace: businessId, user: userId, status: 'active' }) || await Business.exists({ _id: businessId, owner: userId }));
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
    const business = mongoose.connection.readyState === 1
      ? await Business.findById(businessId).select('owner').lean()
      : await Business.findOne({ _id: businessId, ...businessMembershipFilter(userId) }).select('owner').lean();
    if (!business) {
      return res.status(404).json({ error: 'Business not found.' });
    }

    const isOwner = business.owner.equals(userId);
    if (!isOwner && mongoose.connection.readyState === 1 && !await WorkspaceMembership.exists({ workspace: business._id, user: userId, status: 'active' })) {
      return res.status(404).json({ error: 'Business not found.' });
    }
    if (ownerOnly && !isOwner) {
      return res.status(403).json({ error: 'Business owner access is required.' });
    }

    req.tenant = { businessId: business._id, role: isOwner ? USER_ROLES.BUSINESS_OWNER : USER_ROLES.TEAM_MEMBER };
    return next();
  };
}
