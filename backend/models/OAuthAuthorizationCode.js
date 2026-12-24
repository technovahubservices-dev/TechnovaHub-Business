import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  transactionHash: { type: String, required: true, unique: true },
  codeHash: { type: String, unique: true, sparse: true },
  clientId: { type: String, required: true, index: true },
  redirectUri: { type: String, required: true },
  state: { type: String, maxlength: 2048 },
  codeChallenge: { type: String, required: true },
  codeChallengeMethod: { type: String, required: true, enum: ['S256'] },
  resource: { type: String, required: true },
  scope: { type: [String], required: true, default: [] },
  browserBindingHash: { type: String, required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business' },
  expiresAt: { type: Date, required: true, index: true },
  approvedAt: Date,
  consumedAt: Date,
}, { timestamps: true });

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('OAuthAuthorizationCode', schema);
