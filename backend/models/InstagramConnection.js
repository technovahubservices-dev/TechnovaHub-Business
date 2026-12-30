import mongoose from 'mongoose';

const credentialsSchema = new mongoose.Schema({
  accessToken: { type: String, required: true },
  tokenType: { type: String, default: 'Bearer' },
  expiresAt: Date,
}, { _id: false });

const accountSchema = new mongoose.Schema({
  id: { type: String, required: true },
  username: { type: String, default: '' },
  accountType: { type: String, default: 'UNKNOWN' },
}, { _id: false });

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  connectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  instagramAccountId: { type: String, default: '' },
  // Meta's signed lifecycle callbacks identify the app user separately from
  // the selected professional Instagram account.
  metaUserId: { type: String, default: '', index: true },
  instagramUsername: { type: String, default: '' },
  accountType: { type: String, default: 'UNKNOWN' },
  credentials: { type: credentialsSchema, select: false },
  tokenMetadata: { type: mongoose.Schema.Types.Mixed, select: false },
  grantedPermissions: { type: [String], default: [] },
  pendingAccounts: { type: [accountSchema], select: false },
  clientBusinessId: { type: String, default: '' },
  status: { type: String, enum: ['CONNECTED', 'PENDING_SELECTION', 'RECONNECT_REQUIRED', 'DISCONNECTED'], default: 'CONNECTED', index: true },
  connectedAt: Date,
  lastVerifiedAt: Date,
  disconnectedAt: Date,
}, { timestamps: true, toJSON: { transform: (_doc, value) => { delete value.credentials; delete value.tokenMetadata; delete value.pendingAccounts; return value; } } });

schema.index({ workspace: 1, instagramAccountId: 1 }, { unique: true, partialFilterExpression: { instagramAccountId: { $type: 'string', $gt: '' } } });
schema.index({ workspace: 1, status: 1, updatedAt: -1 });

export default mongoose.model('InstagramConnection', schema);
