import mongoose from 'mongoose';
import BusinessCatalogItem from '../models/BusinessCatalogItem.js';

const kinds = new Set(['PRODUCT', 'SERVICE']);
const validId = (value) => mongoose.isObjectIdOrHexString(value);
const url = (value) => !value || (typeof value === 'string' && /^https:\/\//i.test(value) && value.length <= 2048);

function input(body, partial = false) {
  const output = {};
  if (!partial || body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120) return null;
    output.name = body.name.trim();
  }
  if (!partial || body.kind !== undefined) {
    if (!kinds.has(body.kind)) return null;
    output.kind = body.kind;
  }
  for (const field of ['category', 'description', 'currency']) if (body[field] !== undefined) {
    if (typeof body[field] !== 'string' || body[field].length > (field === 'description' ? 1000 : field === 'category' ? 80 : 3)) return null;
    output[field] = body[field].trim();
  }
  if (body.price !== undefined) { if (body.price !== null && (!Number.isFinite(Number(body.price)) || Number(body.price) < 0)) return null; output.price = body.price === null ? null : Number(body.price); }
  for (const field of ['imageUrl', 'bookingUrl']) if (body[field] !== undefined) { if (!url(body[field])) return null; output[field] = body[field] || ''; }
  if (body.active !== undefined) { if (typeof body.active !== 'boolean') return null; output.active = body.active; }
  return output;
}

export function createBusinessCatalogController(model = BusinessCatalogItem) {
  const workspace = (req) => req.workspace.workspace._id;
  return {
    list: async (req, res) => {
      const kind = req.query.kind ? String(req.query.kind).toUpperCase() : null;
      if (kind && !kinds.has(kind)) return res.status(400).json({ error: 'Choose PRODUCT or SERVICE.' });
      const filter = { workspace: workspace(req), ...(kind ? { kind } : {}) };
      return res.json({ items: await model.find(filter).sort({ updatedAt: -1 }).lean(), source: 'INTERNAL' });
    },
    create: async (req, res) => {
      const data = input(req.body || {});
      if (!data) return res.status(400).json({ error: 'Provide a valid catalogue item.' });
      const item = await model.create({ ...data, workspace: workspace(req), createdBy: req.user._id, updatedBy: req.user._id });
      return res.status(201).json({ item });
    },
    update: async (req, res) => {
      if (!validId(req.params.id)) return res.status(400).json({ error: 'Invalid catalogue item ID.' });
      const data = input(req.body || {}, true);
      if (!data) return res.status(400).json({ error: 'Provide valid catalogue fields.' });
      const item = await model.findOneAndUpdate({ _id: req.params.id, workspace: workspace(req) }, { ...data, updatedBy: req.user._id }, { new: true, runValidators: true }).lean();
      return item ? res.json({ item }) : res.status(404).json({ error: 'Catalogue item not found.' });
    },
    remove: async (req, res) => {
      if (!validId(req.params.id)) return res.status(400).json({ error: 'Invalid catalogue item ID.' });
      const result = await model.deleteOne({ _id: req.params.id, workspace: workspace(req) });
      return result.deletedCount ? res.status(204).end() : res.status(404).json({ error: 'Catalogue item not found.' });
    },
  };
}
