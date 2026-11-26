import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true },
  googleConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleConnection', required: true },
  accountResource: { type: String, required: true, trim: true },
  locationResource: { type: String, required: true, trim: true },
  displayName: { type: String, trim: true, maxlength: 300 },
  address: { type: mongoose.Schema.Types.Mixed },
  linkedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  linkedAt: { type: Date, default: Date.now },
  status: { type: String, enum: ['linked', 'unlinked'], default: 'linked', required: true },
  unlinkedAt: Date,
}, { timestamps: true });
schema.index({ workspace: 1, locationResource: 1 }, { unique: true });
schema.index({ workspace: 1, googleConnection: 1, accountResource: 1 });
schema.index({ googleConnection: 1, locationResource: 1 });
export default mongoose.model('GoogleLocationLink', schema);
