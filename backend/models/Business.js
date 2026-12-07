import mongoose from 'mongoose';
import { USER_ROLES } from './User.js';

export const MAX_BUSINESS_NAME_LENGTH = 120;

const memberSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  role: { type: String, enum: [USER_ROLES.TEAM_MEMBER, USER_ROLES.ADMINISTRATOR, USER_ROLES.MANAGER, USER_ROLES.STAFF], default: USER_ROLES.TEAM_MEMBER, required: true },
}, { _id: false });

const googlePostTargetSchema = new mongoose.Schema({
  accountId: { type: String, required: true },
  locationId: { type: String, required: true },
}, { _id: false });

const businessSchema = new mongoose.Schema({
  businessName: { type: String, required: true, trim: true, maxlength: MAX_BUSINESS_NAME_LENGTH },
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  googlePostTargets: { type: [googlePostTargetSchema], default: undefined, select: false },
  members: {
    type: [memberSchema],
    default: [],
    validate: {
      validator: (members) => new Set(members.map(({ user }) => String(user))).size === members.length,
      message: 'A user can appear in the members list only once.',
    },
  },
}, { timestamps: true });

businessSchema.index({ 'members.user': 1 });

export default mongoose.model('Business', businessSchema);
