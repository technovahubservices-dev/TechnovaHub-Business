import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, unique: true, index: true },
  enabled: { type: Boolean, default: false },
  recipientEmail: { type: String, trim: true, lowercase: true, maxlength: 254 },
  postPublishedEmailEnabled: { type: Boolean, default: false },
  timezone: { type: String, default: 'Asia/Kolkata', maxlength: 100 },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

export default mongoose.model('MonthlyReportSettings', schema);
