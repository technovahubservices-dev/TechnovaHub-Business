import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  googleConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleConnection', required: true },
  accountResource: { type: String, required: true, trim: true },
  requestId: { type: String, required: true, trim: true, maxlength: 50 },
  status: { type: String, enum: ['DRAFT', 'VALIDATED', 'MATCH_FOUND', 'CREATED', 'PENDING_VERIFICATION', 'VERIFIED', 'FAILED'], default: 'DRAFT', index: true },
  businessInfo: { type: mongoose.Schema.Types.Mixed, required: true },
  matches: { type: [mongoose.Schema.Types.Mixed], default: [] },
  locationResource: String,
  locationId: String,
  verificationState: { type: String, default: 'UNKNOWN' },
  verificationOptions: { type: [mongoose.Schema.Types.Mixed], default: [] },
  verificationResource: { type: String, trim: true },
  errorCode: String,
  errorMessage: String,
  errorStage: String,
  validatedAt: Date,
  createdAtGoogle: Date,
  verifiedAt: Date,
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
schema.index({ workspace: 1, requestId: 1 }, { unique: true });
schema.index({ workspace: 1, locationResource: 1 });
export default mongoose.model('GoogleProfileOnboarding', schema);
