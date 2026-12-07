import { createHash, randomBytes } from 'node:crypto';
import Business from '../models/Business.js';
import User, { normalizeEmail } from '../models/User.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import WorkspaceInvitation from '../models/WorkspaceInvitation.js';
import { recordAudit } from '../services/auditService.js';
import { notifySafely } from '../services/notificationService.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const publicMember = (m) => ({ id: m.user._id, name: m.user.name, email: m.user.email, role: m.role, locationIds: m.locationIds || [], status: m.status, joinedAt: m.joinedAt });
export function createWorkspaceController() {
  async function list(req, res) {
    const memberships = await WorkspaceMembership.find({ user: req.user._id, status: 'active' }).populate('workspace', 'businessName owner').lean();
    const owned = await Business.find({ owner: req.user._id }).select('businessName owner').lean();
    await Promise.all(owned.map((workspace) => WorkspaceMembership.updateOne(
      { workspace: workspace._id, user: req.user._id },
      { $set: { role: 'business_owner', status: 'active', joinedAt: new Date() } },
      { upsert: true },
    )));
    const seen = new Set();
    const workspaces = [...owned.map((w) => ({ id: w._id, name: w.businessName, role: 'business_owner' })), ...memberships.map((m) => ({ id: m.workspace._id, name: m.workspace.businessName, role: m.role }))].filter((w) => !seen.has(String(w.id)) && seen.add(String(w.id)));
    return res.json({ workspaces });
  }
  async function get(req, res) { return res.json({ workspace: { id: req.workspace._id, name: req.workspace.businessName, role: req.workspace.role } }); }
  async function activate(req, res) {
    await User.updateOne({ _id: req.user._id }, { $set: { activeWorkspace: req.workspace._id } });
    return res.json({ activeWorkspace: req.workspace._id });
  }
  async function members(req, res) {
    const rows = await WorkspaceMembership.find({ workspace: req.params.workspaceId, status: 'active' }).populate('user', 'name email').lean();
    return res.json({ members: rows.map(publicMember) });
  }
  async function invite(req, res) {
    const email = normalizeEmail(req.body?.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'A valid email address is required.' });
    const role = ['team_member', 'administrator', 'manager', 'staff'].includes(req.body?.role) ? req.body.role : 'team_member';
    const locationIds = Array.isArray(req.body?.locationIds) ? req.body.locationIds.filter((value) => typeof value === 'string').slice(0, 100) : [];
    const token = randomBytes(32).toString('base64url');
    const invitation = await WorkspaceInvitation.create({ workspace: req.params.workspaceId, email, invitedBy: req.user._id, role, locationIds, tokenHash: hash(token), expiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000) });
    await recordAudit({ workspace: req.params.workspaceId, actor: req.user._id, action: 'workspace.invitation_created', resourceType: 'invitation', resourceId: invitation._id.toString() });
    return res.status(201).json({ invitationId: invitation._id, token, expiresAt: invitation.expiresAt });
  }
  async function accept(req, res) {
    const invitation = await WorkspaceInvitation.findOne({ tokenHash: hash(req.params.token), expiresAt: { $gt: new Date() }, acceptedAt: { $exists: false } }).select('+tokenHash');
    if (!invitation) return res.status(410).json({ error: 'Invitation is expired or already used.' });
    if (normalizeEmail(req.user.email) !== invitation.email) return res.status(403).json({ error: 'This invitation belongs to another email address.' });
    await WorkspaceMembership.updateOne({ workspace: invitation.workspace, user: req.user._id }, { $set: { role: invitation.role || 'team_member', locationIds: invitation.locationIds || [], status: 'active', joinedAt: new Date(), invitedBy: invitation.invitedBy } }, { upsert: true });
    await Business.updateOne({ _id: invitation.workspace }, { $addToSet: { members: { user: req.user._id, role: 'team_member' } } });
    await WorkspaceInvitation.updateOne({ _id: invitation._id }, { $set: { acceptedAt: new Date() } });
    void notifySafely({ workspace: invitation.workspace, recipient: req.user._id, type: 'TEAM_MEMBERSHIP', title: 'Workspace membership updated', message: 'You joined the workspace team.', relatedResourceType: 'membership', relatedResourceId: req.user._id.toString() });
    await recordAudit({ workspace: invitation.workspace, actor: req.user._id, action: 'workspace.invitation_accepted', resourceType: 'membership', resourceId: req.user._id.toString() });
    return res.status(204).end();
  }
  async function removeMember(req, res) {
    if (String(req.params.userId) === String(req.user._id)) return res.status(400).json({ error: 'The workspace owner cannot remove themselves.' });
    const result = await WorkspaceMembership.updateOne({ workspace: req.params.workspaceId, user: req.params.userId, role: 'team_member' }, { $set: { status: 'removed' } });
    if (!result.matchedCount) return res.status(404).json({ error: 'Team member not found.' });
    await recordAudit({ workspace: req.params.workspaceId, actor: req.user._id, action: 'workspace.member_removed', resourceType: 'user', resourceId: req.params.userId });
    return res.status(204).end();
  }
  async function changeRole(req, res) {
    const allowed = ['team_member', 'administrator', 'manager', 'staff'];
    if (!allowed.includes(req.body?.role)) return res.status(400).json({ error: 'Unsupported workspace role.' });
    const result = await WorkspaceMembership.updateOne({ workspace: req.params.workspaceId, user: req.params.userId, status: 'active' }, { $set: { role: req.body.role, locationIds: Array.isArray(req.body.locationIds) ? req.body.locationIds.filter((v) => typeof v === 'string').slice(0, 100) : [] } });
    if (!result.matchedCount) return res.status(404).json({ error: 'Active member not found.' });
    await recordAudit({ workspace: req.params.workspaceId, actor: req.user._id, action: 'workspace.member_role_changed', resourceType: 'user', resourceId: req.params.userId });
    return res.status(204).end();
  }
  return { list, get, activate, members, invite, accept, removeMember, changeRole };
}
