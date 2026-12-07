import mongoose from 'mongoose';
import { USER_ROLES } from './User.js';

export const MEMBERSHIP_STATUS = Object.freeze({ ACTIVE: 'active', INVITED: 'invited', REMOVED: 'removed' });
const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  role: { type: String, enum: [USER_ROLES.BUSINESS_OWNER, USER_ROLES.TEAM_MEMBER, USER_ROLES.ADMINISTRATOR, USER_ROLES.MANAGER, USER_ROLES.STAFF], required: true },
  locationIds: { type: [String], default: [] },
  status: { type: String, enum: Object.values(MEMBERSHIP_STATUS), default: MEMBERSHIP_STATUS.ACTIVE, required: true },
  invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  joinedAt: { type: Date, default: Date.now },
}, { timestamps: true });
schema.index({ workspace: 1, user: 1 }, { unique: true });
schema.index({ user: 1, status: 1 });
export default mongoose.model('WorkspaceMembership', schema);
