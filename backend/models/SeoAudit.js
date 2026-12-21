import mongoose from 'mongoose';

const findingSchema = new mongoose.Schema({
  code: { type: String, required: true, trim: true, maxlength: 100 },
  severity: { type: String, enum: ['INFO', 'WARNING', 'ERROR'], required: true },
  category: { type: String, enum: ['TECHNICAL', 'ON_PAGE', 'STRUCTURED_DATA', 'PERFORMANCE', 'LOCAL', 'KEYWORD'], default: 'TECHNICAL' },
  status: { type: String, enum: ['OPEN', 'IN_PROGRESS', 'FIXED', 'IGNORED'], default: 'OPEN' },
  title: { type: String, trim: true, maxlength: 240 },
  message: { type: String, trim: true, maxlength: 1000 },
  evidence: { type: String, trim: true, maxlength: 2000 },
  whyItMatters: { type: String, trim: true, maxlength: 1000 },
  recommendation: { type: String, trim: true, maxlength: 1000 },
  implementationGuidance: { type: String, trim: true, maxlength: 2000 },
  url: { type: String, trim: true, maxlength: 2048 },
  detectedAt: { type: Date, default: Date.now },
  resolvedAt: Date,
  resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { _id: true });

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  locationId: { type: String, default: null, index: true },
  url: { type: String, required: true, maxlength: 2048 },
  idempotencyKey: { type: String, trim: true, maxlength: 200 },
  status: { type: String, enum: ['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED'], required: true },
  jobId: { type: String, trim: true, maxlength: 200 },
  executionAttempt: { type: Number, min: 0, default: 0 },
  leaseId: { type: String, trim: true, maxlength: 200, default: null },
  leaseUntil: { type: Date, default: null, index: true },
  heartbeatAt: { type: Date, default: null },
  scheduleId: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoAuditSchedule', default: null, index: true },
  score: { type: Number, min: 0, max: 100, default: null },
  scoreBreakdown: { type: mongoose.Schema.Types.Mixed, default: null },
  scoreVersion: { type: String, trim: true, maxlength: 40, default: '3.0.0' },
  coverage: { type: mongoose.Schema.Types.Mixed, default: null },
  progress: { type: mongoose.Schema.Types.Mixed, default: null },
  cancelRequested: { type: Boolean, default: false },
  renderStatus: { type: String, trim: true, maxlength: 40, default: null },
  performanceMeasurements: { type: mongoose.Schema.Types.Mixed, default: null },
  providerMeasurements: { type: mongoose.Schema.Types.Mixed, default: null },
  pagesCrawled: { type: Number, min: 0, default: null },
  crawlStatus: { type: String, default: null },
  crawlVersion: { type: Number, default: 2 },
  robotsChecked: { type: Boolean, default: null },
  robotsStatus: { type: String, default: null },
  sitemapStatus: { type: String, default: null },
  sitemapUrlsDiscovered: { type: Number, min: 0, default: null },
  httpsStatus: { type: String, default: null },
  limits: { type: mongoose.Schema.Types.Mixed, default: null },
  brokenLinks: { type: [mongoose.Schema.Types.Mixed], default: undefined },
  externalLinks: { type: [mongoose.Schema.Types.Mixed], default: undefined },
  brokenExternalLinks: { type: [mongoose.Schema.Types.Mixed], default: undefined },
  pageFindings: { type: [mongoose.Schema.Types.Mixed], default: undefined },
  findings: { type: [findingSchema], default: [] },
  recommendations: { type: [String], default: [] },
  checkedAt: { type: Date, default: Date.now },
  startedAt: Date,
  completedAt: Date,
  error: { type: String, trim: true, maxlength: 500 },
  errorCode: { type: String, trim: true, maxlength: 100 },
}, { timestamps: true });

schema.index({ workspace: 1, createdAt: -1 });
schema.index({ workspace: 1, locationId: 1, createdAt: -1 });
schema.index({ workspace: 1, url: 1, createdAt: -1 });
schema.index({ workspace: 1, status: 1, createdAt: -1 });
schema.index({ status: 1, leaseUntil: 1, startedAt: 1 });
schema.index({ workspace: 1, idempotencyKey: 1 }, { unique: true, sparse: true });

export default mongoose.model('SeoAudit', schema);
