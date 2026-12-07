import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  kind: { type: String, enum: ['PRODUCT', 'SERVICE'], required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  category: { type: String, trim: true, maxlength: 80, default: '' },
  description: { type: String, trim: true, maxlength: 1000, default: '' },
  price: { type: Number, min: 0, default: null },
  currency: { type: String, trim: true, uppercase: true, maxlength: 3, default: 'INR' },
  imageUrl: { type: String, trim: true, maxlength: 2048, default: '' },
  bookingUrl: { type: String, trim: true, maxlength: 2048, default: '' },
  active: { type: Boolean, default: true },
  source: { type: String, enum: ['INTERNAL'], default: 'INTERNAL' },
  googleSync: [{
    locationResource: { type: String, required: true },
    status: { type: String, enum: ['SYNCED', 'FAILED', 'NOT_ELIGIBLE', 'NOT_CONNECTED'], required: true },
    syncedAt: Date,
    error: { type: String, maxlength: 500 },
  }],
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

schema.index({ workspace: 1, kind: 1, updatedAt: -1 });
export default mongoose.model('BusinessCatalogItem', schema);
