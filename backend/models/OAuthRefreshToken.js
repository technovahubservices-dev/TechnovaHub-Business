import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  tokenHash: { type: String, required: true, unique: true },
  clientId: { type: String, required: true, index: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  issuer: { type: String, required: true },
  audience: { type: String, required: true },
  scope: { type: [String], required: true, default: [] },
  familyId: { type: String, required: true, index: true },
  expiresAt: { type: Date, required: true, index: true },
  usedAt: Date,
  revokedAt: Date,
  replacedByHash: String,
}, { timestamps: true });

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('OAuthRefreshToken', schema);
