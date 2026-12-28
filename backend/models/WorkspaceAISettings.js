import mongoose from 'mongoose';

export const REVIEW_REPLY_MODES = ['SUGGESTIONS_ONLY', 'AUTOMATIC'];
export const CONSENT_STATUSES = ['NOT_GRANTED', 'GRANTED', 'REVOKED'];
export const REPLY_TONES = ['PROFESSIONAL', 'FRIENDLY', 'WARM', 'CONCISE'];

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, unique: true, index: true },
  reviewReplyMode: { type: String, enum: REVIEW_REPLY_MODES, default: 'SUGGESTIONS_ONLY' },
  automaticRepliesEnabled: { type: Boolean, default: false },
  syncEnabled: { type: Boolean, default: false },
  aiDraftGenerationEnabled: { type: Boolean, default: true },
  eligibleRatings: { type: [Number], default: [4, 5], validate: { validator: (v) => v.length > 0 && v.every((n) => Number.isInteger(n) && n >= 1 && n <= 5) } },
  excludedReviewConditions: { type: [String], default: ['negative', 'empty', 'sensitive'] },
  replyTone: { type: String, enum: REPLY_TONES, default: 'FRIENDLY' },
  businessContext: { type: String, maxlength: 2000, default: '' },
  generationPreferences: { type: mongoose.Schema.Types.Mixed, default: {} },
  consentStatus: { type: String, enum: CONSENT_STATUSES, default: 'NOT_GRANTED' },
  consentAcceptedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  consentAcceptedAt: Date,
  consentVersion: String,
  enabledAt: Date,
  disabledAt: Date,
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

export default mongoose.model('WorkspaceAISettings', schema);
