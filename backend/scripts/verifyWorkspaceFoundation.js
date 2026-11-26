import dotenv from 'dotenv';
import mongoose from 'mongoose';
import Business from '../models/Business.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';

dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
const uri = process.env.MONGODB_URI?.trim();
if (!uri) throw new Error('MONGODB_URI is required.');
try {
  await mongoose.connect(uri, { bufferCommands: false, serverSelectionTimeoutMS: 10000 });
  const businesses = await Business.find({}).select('businessName owner members googlePostTargets').lean();
  const memberships = await WorkspaceMembership.find({}).select('workspace user role status').lean();
  const connections = await GoogleConnection.find({}).select('_id user workspace').lean();
  const links = await GoogleLocationLink.find({}).select('workspace googleConnection accountResource locationResource status').lean();
  const duplicateMemberships = await WorkspaceMembership.aggregate([{ $group: { _id: { workspace: '$workspace', user: '$user' }, count: { $sum: 1 } } }, { $match: { count: { $gt: 1 } } }]);
  const duplicateLinks = await GoogleLocationLink.aggregate([{ $group: { _id: { workspace: '$workspace', location: '$locationResource' }, count: { $sum: 1 } } }, { $match: { count: { $gt: 1 } } }]);
  console.log(JSON.stringify({
    counts: { businesses: businesses.length, memberships: memberships.length, connections: connections.length, links: links.length },
    businesses: businesses.map((b) => ({ name: b.businessName, ownerMembership: memberships.some((m) => String(m.workspace) === String(b._id) && String(m.user) === String(b.owner) && m.role === 'business_owner' && m.status === 'active'), legacyMembers: b.members?.length ?? 0, legacyTargets: b.googlePostTargets?.length ?? 0 })),
    connections: connections.map((c) => ({ associated: Boolean(c.workspace), workspaceMatchesOwner: businesses.some((b) => String(b._id) === String(c.workspace) && String(b.owner) === String(c.user)) })),
    links: links.map((l) => ({ workspaceExists: businesses.some((b) => String(b._id) === String(l.workspace)), connectionExists: connections.some((c) => String(c._id) === String(l.googleConnection)), workspaceConnectionMatch: connections.some((c) => String(c._id) === String(l.googleConnection) && String(c.workspace) === String(l.workspace)), validResource: /^accounts\/[^/]+\/locations\/[^/]+$/.test(l.locationResource), status: l.status })),
    duplicateMembershipGroups: duplicateMemberships.length,
    duplicateLinkGroups: duplicateLinks.length,
    legacyTargetTotal: businesses.reduce((n, b) => n + (b.googlePostTargets?.length ?? 0), 0),
  }, null, 2));
} finally { await mongoose.disconnect(); }
