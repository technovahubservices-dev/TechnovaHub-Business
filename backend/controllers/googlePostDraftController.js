import mongoose from 'mongoose';
import ContentDraft from '../models/ContentDraft.js';
import GoogleDriveMedia from '../models/GoogleDriveMedia.js';
import { createGooglePostGenerationService } from '../services/googlePostGenerationService.js';
import { resolveGooglePostScope } from '../services/googlePostScope.js';
import { localDateToUtc, assertTimezone } from '../services/postTimezone.js';
import { readPostPayload } from '../services/googlePostPayload.js';

const scope = (req) => ({ workspace: req.tenant.businessId, googleConnection: req.body?.connectionId || req.query.connectionId, accountId: req.body?.accountId || req.query.accountId, locationId: req.body?.locationId || req.query.locationId });
const crossPublish = (body) => body?.alsoPublishToInstagram === true ? { enabled: true, connection: body.instagramConnectionId, mediaAsset: body.instagramMediaAssetId } : { enabled: false };

export function createGooglePostDraftController(gemini, dependencies = {}) {
  const service = dependencies.service ?? createGooglePostGenerationService({ gemini, keywordContextLoader: dependencies.keywordContextLoader });
  const resolveScope = dependencies.resolveScope ?? resolveGooglePostScope;
  const draftModel = dependencies.draftModel ?? ContentDraft;
  const mediaModel = dependencies.mediaModel ?? GoogleDriveMedia;
  const guard = async (req) => { const s = scope(req); return s.googleConnection && s.accountId && s.locationId && await resolveScope(s) ? s : null; };
  const filter = (req, s) => ({ _id: req.params.id, ...s });
  const invalid = (res) => res.status(403).json({ error: 'A linked Google location is required.' });
  const adminOnly = (req, res) => req.tenant?.role === 'business_owner' || req.tenant?.role === 'administrator' || (res.status(403).json({ error: 'Administrator access is required.', code: 'admin_required' }), false);
  const validateDriveMedia = async (body, s) => {
    const id = body?.mediaAssetId;
    if (id === undefined || id === null || id === '') return null;
    if (!mongoose.isObjectIdOrHexString(id)) throw Object.assign(new Error('A valid media ID is required.'), { status: 400, code: 'invalid_media_id' });
    const media = await mediaModel.findOne({ _id: id, workspace: s.workspace, status: 'AVAILABLE' }).select('_id').lean();
    if (!media) throw Object.assign(new Error('The selected image must belong to this workspace and be AVAILABLE.'), { status: 409, code: 'media_not_available' });
    return media._id;
  };
  return {
    create: async (req, res) => {
      const s = await guard(req); if (!s) return invalid(res);
      try {
        const body = req.body ?? {};
        if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 100 || typeof body.content !== 'string' || body.content.length > 1500 || !['STANDARD', 'EVENT', 'OFFER'].includes(body.topicType || 'STANDARD')) return res.status(400).json({ error: 'Invalid draft fields.', code: 'invalid_draft' });
        const post = readPostPayload({ confirmed: true, topicType: body.topicType || 'STANDARD', summary: body.content, media: Array.isArray(body.media) ? body.media : [], ...(body.callToAction !== undefined ? { callToAction: body.callToAction } : {}), ...(body.event !== undefined ? { event: body.event } : {}), ...(body.offer !== undefined ? { offer: body.offer } : {}) });
        if (post.error) return res.status(400).json({ error: post.error, code: 'invalid_draft' });
        const timezone = body.scheduledTimezone || 'Asia/Kolkata'; assertTimezone(timezone);
        const scheduledAt = localDateToUtc(body.scheduledAt, timezone);
        if (!(scheduledAt > new Date())) return res.status(400).json({ error: 'A future scheduledAt is required.', code: 'invalid_schedule' });
        const mediaAsset = await validateDriveMedia(body, s);
        const draft = await draftModel.create({ workspace: s.workspace, googleConnection: s.googleConnection, accountId: s.accountId, locationId: s.locationId, title: body.title.trim(), content: body.content, topicType: body.topicType || 'STANDARD', media: Array.isArray(body.media) ? body.media : [], ...(mediaAsset ? { mediaAsset } : {}), callToAction: body.callToAction, event: body.event, offer: body.offer, instagramCrossPublish: crossPublish(body), scheduledAt, scheduledTimezone: timezone, status: 'DRAFT', approvalStatus: 'PENDING', suggestedCta: typeof body.suggestedCta === 'string' ? body.suggestedCta : null, createdBy: req.user._id, updatedBy: req.user._id });
        return res.status(201).json({ draft });
      } catch (error) { return res.status(error.status || 400).json({ error: error.message || 'Invalid draft.', code: error.code || 'invalid_draft' }); }
    },
    update: async (req, res) => {
      if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ error: 'Invalid draft ID.' });
      const s = await guard(req); if (!s) return invalid(res);
      const current = await draftModel.findOne(filter(req, s)).select('aiGenerated status approvalStatus').lean();
      if (!current) return res.status(404).json({ error: 'Editable draft not found.' });
      if (current.status === 'PUBLISHED' || current.status === 'REJECTED' || current.status === 'SCHEDULED' || current.approvalStatus === 'APPROVED') return res.status(409).json({ error: 'This draft is no longer editable.', code: 'draft_not_editable' });
      if (current.aiGenerated && !adminOnly(req, res)) return;
      const allowed = {};
      for (const key of ['title', 'content', 'topicType', 'suggestedCta', 'scheduledAt', 'scheduledTimezone', 'callToAction', 'event', 'offer', 'media']) if (req.body[key] !== undefined) allowed[key] = req.body[key];
      if (req.body.mediaAssetId !== undefined) allowed.mediaAsset = await validateDriveMedia(req.body, s);
      if (req.body.topicType !== undefined || req.body.content !== undefined || req.body.media !== undefined || req.body.callToAction !== undefined || req.body.event !== undefined || req.body.offer !== undefined) {
        const post = readPostPayload({ confirmed: true, topicType: req.body.topicType || 'STANDARD', summary: req.body.content || '', media: req.body.media || [], ...(req.body.callToAction !== undefined ? { callToAction: req.body.callToAction } : {}), ...(req.body.event !== undefined ? { event: req.body.event } : {}), ...(req.body.offer !== undefined ? { offer: req.body.offer } : {}) });
        if (post.error) return res.status(400).json({ error: post.error, code: 'invalid_draft' });
      }
      allowed.updatedBy = req.user._id;
      const draft = await draftModel.findOneAndUpdate({ ...filter(req, s), status: 'DRAFT', approvalStatus: 'PENDING' }, { $set: allowed }, { new: true, runValidators: true }).lean();
      return draft ? res.json({ draft }) : res.status(409).json({ error: 'Draft changed concurrently.', code: 'draft_not_editable' });
    },
    regenerate: async (req, res) => { const s = await guard(req); if (!s) return invalid(res); const old = await draftModel.findOne({ ...filter(req, s), aiGenerated: true, approvalStatus: 'PENDING', status: 'DRAFT' }).lean(); if (!old) return res.status(404).json({ error: 'Draft is not eligible for regeneration.' }); const draft = await service.generate({ ...s, type: old.topicType, category: req.body.category || 'general', scheduledAt: old.scheduledAt, timezone: old.scheduledTimezone || 'UTC', userId: req.user._id }); return res.status(201).json({ draft }); },
    approve: async (req, res) => { const s = await guard(req); if (!s) return invalid(res); const draft = await draftModel.findOneAndUpdate({ ...filter(req, s), status: 'DRAFT', approvalStatus: 'PENDING' }, { $set: { approvalStatus: 'APPROVED', updatedBy: req.user._id } }, { new: true }).lean(); return draft ? res.json({ draft }) : res.status(409).json({ error: 'Draft is not awaiting approval.', code: 'draft_not_approvable' }); },
    reject: async (req, res) => { const s = await guard(req); if (!s) return invalid(res); const draft = await draftModel.findOneAndUpdate({ ...filter(req, s), status: { $in: ['DRAFT', 'SCHEDULED'] }, approvalStatus: 'PENDING' }, { $set: { approvalStatus: 'REJECTED', status: 'REJECTED', updatedBy: req.user._id } }, { new: true }).lean(); return draft ? res.json({ draft }) : res.status(409).json({ error: 'Draft is not awaiting rejection.', code: 'draft_not_rejectable' }); },
    list: async (req, res) => { const s = await guard(req); if (!s) return invalid(res); return res.json({ drafts: await draftModel.find({ ...s }).sort('scheduledAt').lean() }); },
  };
}
