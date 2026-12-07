import mongoose from 'mongoose';
const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  role: { type: String, enum: ['team_member', 'administrator', 'manager', 'staff'], default: 'team_member', required: true },
  locationIds: { type: [String], default: [] },
  tokenHash: { type: String, required: true, unique: true, select: false },
  invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  expiresAt: { type: Date, required: true },
  acceptedAt: Date,
}, { timestamps: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
schema.index({ workspace: 1, email: 1, acceptedAt: 1 });
export default mongoose.model('WorkspaceInvitation', schema);
