import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, unique: true, index: true },
  automaticPostsEnabled: { type: Boolean, default: false },
  postMode: { type: String, enum: ['AUTOMATIC', 'SUGGESTIONS_ONLY'], default: 'SUGGESTIONS_ONLY' },
  consentStatus: { type: String, enum: ['NOT_GRANTED', 'GRANTED', 'REVOKED'], default: 'NOT_GRANTED' },
  consentVersion: String, consentAcceptedAt: Date, consentRevokedAt: Date,
  postingFrequency: { type: String, enum: ['WEEKLY', 'CUSTOM'], default: 'WEEKLY' },
  preferredPostingDays: { type: [Number], default: [] }, preferredPostingTimes: { type: [String], default: [] },
  timezone: { type: String, default: 'UTC', maxlength: 100 },
  enabledContentCategories: { type: [String], default: [] },
  googleConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleConnection' },
  accountId: String, locationId: String,
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
schema.index({ workspace: 1, googleConnection: 1, accountId: 1, locationId: 1 }, { unique: true, sparse: true });
export default mongoose.model('GooglePostAutomationSettings', schema);
