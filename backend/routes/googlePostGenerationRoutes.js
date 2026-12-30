import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { createGooglePostGenerationController } from '../controllers/googlePostGenerationController.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import { createGooglePostDraftController } from '../controllers/googlePostDraftController.js';
import { createGooglePostDraftGetController } from '../controllers/googlePostDraftGetController.js';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';
import { createGooglePostGenerationService, createGooglePostKeywordContextLoader, createGooglePostProfileContextLoader } from '../services/googlePostGenerationService.js';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';
import { googlePerformanceClient } from '../services/googlePerformanceClient.js';
import { createGoogleDriveMediaService } from '../services/googleDriveMediaService.js';
import { createGoogleDriveMediaAssetService } from '../services/googleDriveMediaAssetService.js';
import { createOpenAIImageGenerationService } from '../services/openaiImageGenerationService.js';
import AIGenerationUsage from '../models/AIGenerationUsage.js';
import { createWorkspaceBrandingService } from '../services/workspaceBrandingService.js';
const requireAdminOrOwner = (req, res, next) => req.tenant?.role === 'business_owner' || req.tenant?.role === 'administrator' ? next() : res.status(403).json({ error: 'Administrator access is required.', code: 'admin_required' });
export default function createGooglePostGenerationRoutes(jwtConfig, gemini, googleConfig, openAIConfig){const r=Router(),connectionService=googleConfig&&createGoogleConnectionService(googleConfig),contextLoader=createGooglePostProfileContextLoader({connectionService,profileClient:googleBusinessProfileClient}),keywordContextLoader=createGooglePostKeywordContextLoader({connectionService,performanceClient:googlePerformanceClient}),driveMediaService=connectionService&&createGoogleDriveMediaService({connectionService}),assetService=connectionService&&createGoogleDriveMediaAssetService({connectionService}),brandingLoader=assetService?createWorkspaceBrandingService({assetService}).loadForGeneration:null,imageGenerator=createOpenAIImageGenerationService({config:openAIConfig}),generationService=createGooglePostGenerationService({gemini,businessContextLoader:contextLoader,keywordContextLoader,imageGenerator,driveMediaService,brandingLoader,settingsModel:WorkspaceAISettings,usageModel:AIGenerationUsage,generationLimits:openAIConfig}),c=createGooglePostGenerationController(gemini,contextLoader,{keywordContextLoader,service:generationService}),d=createGooglePostDraftController(gemini,{keywordContextLoader,service:generationService}),g=createGooglePostDraftGetController();r.use(requireAuth(jwtConfig),requireTenantAccess({getBusinessId:req=>req.query.businessId||req.body?.businessId}));r.post('/generate',c.generate);r.post('/generate-test',c.test);r.post('/weekly',requireAdminOrOwner,c.weekly);r.post('/drafts',d.create);r.get('/drafts',d.list);r.get('/drafts/:id',g);r.patch('/drafts/:id',d.update);r.post('/drafts/:id/regenerate',requireAdminOrOwner,d.regenerate);r.post('/drafts/:id/approve',requireAdminOrOwner,d.approve);r.post('/drafts/:id/reject',requireAdminOrOwner,d.reject);return r;}
