import mongoose from 'mongoose';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import ContentDraft from '../models/ContentDraft.js';
import GooglePostManualTestGeneration from '../models/GooglePostManualTestGeneration.js';
import { recordAudit } from '../services/auditService.js';
import { createGooglePostGenerationService, generationSlotKey } from '../services/googlePostGenerationService.js';
import { automaticWeeklyWeekKey } from '../services/googlePostWeeklyGenerationGuard.js';
import { resolveGooglePostScope } from '../services/googlePostScope.js';
const scope=(req)=>({workspace:req.tenant.businessId,googleConnection:req.body?.connectionId||req.query?.connectionId,accountId:req.body?.accountId||req.query?.accountId,locationId:req.body?.locationId||req.query?.locationId});
export function createGooglePostGenerationController(gemini, businessContextLoader, dependencies = {}) { const service=dependencies.service ?? createGooglePostGenerationService({gemini, businessContextLoader, keywordContextLoader:dependencies.keywordContextLoader}); const draftStore=dependencies.draftModel ?? ContentDraft; const settingsStore=dependencies.settingsModel ?? GooglePostAutomationSettings; const resolveScope=dependencies.resolveScope ?? resolveGooglePostScope; const guard=async(req)=>{const s=scope(req); if(!s.googleConnection||!s.accountId||!s.locationId) throw Object.assign(new Error('Google location scope is required.'),{status:400}); if(!await resolveScope(s)) throw Object.assign(new Error('Google location is not linked.'),{status:403}); return s;}; const fail=(res,e)=>res.status(e.status||502).json({error:e.message||'Generation failed.',code:e.code||'generation_failed'}); return { generate:async(req,res)=>{try{const s=await guard(req); const d=await service.generate({...s,type:req.body.type,category:req.body.category,scheduledAt:req.body.scheduledAt?new Date(req.body.scheduledAt):undefined,timezone:req.body.timezone||'UTC',userId:req.user._id}); return res.status(201).json({draft:d});}catch(e){return fail(res,e);}}, test:async(req,res)=>{try{const s=await guard(req); const slotKey=generationSlotKey({...s,scheduledAt:new Date(0),topicType:'ONE_TIME_TEST'}); const existing=await draftStore.findOne({workspace:s.workspace,googleConnection:s.googleConnection,accountId:s.accountId,locationId:s.locationId,generationSlotKey:slotKey}).lean(); if(existing) return res.status(200).json({draft:existing,deduplicated:true}); const settings=await settingsStore.findOne({workspace:s.workspace,googleConnection:s.googleConnection,accountId:s.accountId,locationId:s.locationId}).lean(); const d=await service.generate({...s,type:'STANDARD',category:(settings?.enabledContentCategories||[])[0]||'general',timezone:settings?.timezone||'UTC',userId:req.user._id,slotKey,brandingMode:'ONE_TIME_TEST'}); return res.status(201).json({draft:d,deduplicated:false});}catch(e){return fail(res,e);}}, weekly:async(req,res)=>{try{const s=await guard(req); const settings=await settingsStore.findOne({workspace:s.workspace,googleConnection:s.googleConnection,accountId:s.accountId,locationId:s.locationId}).lean(); if(!settings) return res.status(400).json({error:'Automation settings are required.'}); const drafts=await service.weekly({...s,settings,userId:req.user._id}); return res.status(201).json({drafts});}catch(e){return fail(res,e);}}, list:async(req,res)=>{try{const s=await guard(req); return res.json({drafts:await draftStore.find({workspace:s.workspace,googleConnection:s.googleConnection,accountId:s.accountId,locationId:s.locationId}).sort('scheduledAt').lean()});}catch(e){return fail(res,e);}} }; }

export function createGooglePostManualWeeklyTestController({ service, settingsModel = GooglePostAutomationSettings, manualTestModel = GooglePostManualTestGeneration, resolveScope = resolveGooglePostScope, auditRecorder = recordAudit, enabled = () => process.env.GOOGLE_POST_WEEKLY_MANUAL_TEST_OVERRIDE === 'true' } = {}) {
  const fail = (res, error) => res.status(error.status || 502).json({ error: error.message || 'Generation failed.', code: error.code || 'generation_failed' });
  return async (req, res) => {
    try {
      if (!enabled()) throw Object.assign(new Error('Manual weekly test generation is disabled.'), { code: 'manual_weekly_test_disabled', status: 404 });
      if (!['business_owner', 'administrator'].includes(req.tenant?.role)) throw Object.assign(new Error('Administrator access is required.'), { code: 'admin_required', status: 403 });
      const s = scope(req);
      if (!s.googleConnection || !s.accountId || !s.locationId) throw Object.assign(new Error('Google location scope is required.'), { status: 400 });
      if (!await resolveScope(s)) throw Object.assign(new Error('Google location is not linked.'), { status: 403 });
      const settings = await settingsModel.findOne({ workspace: s.workspace, googleConnection: s.googleConnection, accountId: s.accountId, locationId: s.locationId }).lean();
      const timezone = settings?.timezone || 'UTC';
      const now = new Date();
      const slotKey = generationSlotKey({ ...s, scheduledAt: new Date(0), topicType: 'MANUAL_WEEKLY_TEST:ONCE' });
      const existingTest = await manualTestModel.findOne({ workspace: s.workspace, generationSlotKey: slotKey }).lean();
      if (existingTest) throw Object.assign(new Error('The one-time weekly test has already been used for this Google target.'), { code: 'manual_weekly_test_already_used', status: 409 });
      const weekKey = automaticWeeklyWeekKey({ scheduledAt: now, timezone });
      await auditRecorder({ workspace: s.workspace, actor: req.user._id, action: 'google_post.manual_weekly_test_started', resourceType: 'google_post_manual_test', resourceId: slotKey, metadata: { googleConnection: String(s.googleConnection), accountId: String(s.accountId), locationId: String(s.locationId), weekKey } });
      const draft = await service.generate({ ...s, type: 'STANDARD', category: (settings?.enabledContentCategories || [])[0] || 'general', timezone, userId: req.user._id, slotKey, weeklyWeekKey: weekKey, manualWeeklyTest: true, brandingMode: 'ONE_TIME_TEST' });
      void Promise.resolve(auditRecorder({ workspace: s.workspace, actor: req.user._id, action: 'google_post.manual_weekly_test_completed', resourceType: 'google_post_manual_test', resourceId: slotKey, metadata: { draftId: String(draft?._id || ''), mediaAssetId: draft?.mediaAsset ? String(draft.mediaAsset) : null, weekKey } })).catch(() => {});
      return res.status(201).json({ draft, manualTest: true });
    } catch (error) { return fail(res, error); }
  };
}
