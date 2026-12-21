import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  stateHash: { type: String, required: true, unique: true },
  browserHash: { type: String, required: true },
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  initiatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  redirectUri: { type: String, required: true },
  expiresAt: { type: Date, required: true, index: true },
  consumedAt: Date,
}, { timestamps: true });

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
schema.index({ workspace: 1, initiatedBy: 1, expiresAt: 1 });

export default mongoose.model('InstagramOAuthState', schema);
