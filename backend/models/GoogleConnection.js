import mongoose from 'mongoose';

const pendingSchema = new mongoose.Schema({
  stateHash: { type: String, required: true },
  browserHash: { type: String, required: true },
  expiresAt: { type: Date, required: true },
}, { _id: false });

const credentialsSchema = new mongoose.Schema({
  access: { type: String, required: true },
  refresh: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  refreshExpiresAt: Date,
  scopes: { type: [String], default: [] },
}, { _id: false });

const operationSchema = new mongoose.Schema({
  id: { type: String, required: true },
  expiresAt: { type: Date, required: true },
}, { _id: false });

function hidePrivateFields(_doc, values) {
  delete values.credentials;
  delete values.pending;
  delete values.operation;
  return values;
}

const googleConnectionSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  // Populated by the workspace migration; optional for backward compatibility.
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', index: true },
  pending: { type: pendingSchema, select: false },
  credentials: { type: credentialsSchema, select: false },
  operation: { type: operationSchema, select: false },
  connectedAt: Date,
  reconnectRequired: Boolean,
  disconnectPending: Boolean,
}, {
  timestamps: true,
  autoCreate: false,
  autoIndex: false,
  toJSON: { transform: hidePrivateFields },
  toObject: { transform: hidePrivateFields },
});

// A single pending attempt per user expires logically without deleting an existing connection.
googleConnectionSchema.index({ 'pending.stateHash': 1 }, { unique: true, sparse: true });

export default mongoose.model('GoogleConnection', googleConnectionSchema);
