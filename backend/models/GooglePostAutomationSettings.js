import mongoose from 'mongoose';
import { isDevelopmentWeeklySchedulerBypassEnabled, weeklyGenerationLeadTimeMinimum } from '../config/development.js';

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, unique: true, index: true },
  // Google remains enabled for existing settings. The explicit flag lets the
  // scheduler keep platform selection separate from consent/mode controls.
  publishToGoogle: { type: Boolean, default: true },
  publishToInstagram: { type: Boolean, default: false },
  instagramConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'InstagramConnection', default: null },
  automaticPostsEnabled: { type: Boolean, default: false },
  imageAutomationEnabled: { type: Boolean, default: false },
  postMode: { type: String, enum: ['AUTOMATIC', 'SUGGESTIONS_ONLY'], default: 'SUGGESTIONS_ONLY' },
  consentStatus: { type: String, enum: ['NOT_GRANTED', 'GRANTED', 'REVOKED'], default: 'NOT_GRANTED' },
  consentVersion: String, consentAcceptedAt: Date, consentRevokedAt: Date,
  postingFrequency: { type: String, enum: ['WEEKLY', 'CUSTOM'], default: 'WEEKLY' },
  preferredPostingDays: { type: [Number], default: [] }, preferredPostingTimes: { type: [String], default: [] },
  generationLeadTimeMinutes: {
    type: Number,
    default: 1440,
    validate: {
      validator(value) {
        const minutes = Number(value);
        const minimum = weeklyGenerationLeadTimeMinimum();
        return Number.isInteger(minutes)
          && minutes >= minimum
          && minutes <= 1440
          && (isDevelopmentWeeklySchedulerBypassEnabled() || minutes >= 15);
      },
      message: 'Generation lead time must be an integer from 15 to 1440 minutes.',
    },
  },
  timezone: { type: String, default: 'UTC', maxlength: 100 },
  // Branding is optional. The original logo remains in the workspace-scoped
  // MediaAsset store; logoUrl is a refreshed signed URL for the UI.
  logoUrl: { type: String, default: null, maxlength: 2048 },
  logoAssetId: { type: mongoose.Schema.Types.ObjectId, ref: 'MediaAsset', default: null },
  // Optional branding overrides. The workspace Business name remains the
  // default source when businessName is empty.
  businessName: { type: String, default: '', trim: true, maxlength: 120 },
  businessAddress: { type: String, default: '', trim: true, maxlength: 500 },
  phoneNumber: { type: String, default: '', trim: true, maxlength: 40 },
  emailAddress: { type: String, default: '', trim: true, lowercase: true, maxlength: 254 },
  websiteUrl: { type: String, default: '', trim: true, maxlength: 2048 },
  tagline: { type: String, default: '', trim: true, maxlength: 240 },
  primaryBrandColor: { type: String, default: '', trim: true, maxlength: 7 },
  secondaryBrandColor: { type: String, default: '', trim: true, maxlength: 7 },
  socialLinks: {
    instagram: { type: String, default: '', trim: true, maxlength: 2048 },
    facebook: { type: String, default: '', trim: true, maxlength: 2048 },
    linkedin: { type: String, default: '', trim: true, maxlength: 2048 },
  },
  enabledContentCategories: { type: [String], default: [] },
  googleConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleConnection' },
  accountId: String, locationId: String,
  generationStatus: {
    lastRunAt: Date,
    lastSuccessAt: Date,
    lastResult: { type: String, enum: ['SUCCESS', 'SKIPPED', 'NO_DUE_SLOTS', 'FAILED'] },
    lastError: String,
    nextExpectedRunAt: Date,
    nextGenerationAt: Date,
    nextPublicationAt: Date,
    nextConfiguredGenerationAt: Date,
    nextConfiguredPublicationAt: Date,
    earliestQueuedPublicationAt: Date,
    generatedCount: { type: Number, default: 0 },
    updatedAt: Date,
  },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
schema.index({ workspace: 1, googleConnection: 1, accountId: 1, locationId: 1 }, { unique: true, sparse: true });
export default mongoose.model('GooglePostAutomationSettings', schema);
