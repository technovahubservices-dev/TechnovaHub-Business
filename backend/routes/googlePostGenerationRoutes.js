import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { createGooglePostGenerationController, createGooglePostManualWeeklyTestController } from '../controllers/googlePostGenerationController.js';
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
import { createGooglePostWeeklyRecoveryController } from '../controllers/googlePostWeeklyRecoveryController.js';
import { createGooglePostWeeklyAutomationTestController } from '../controllers/googlePostWeeklyAutomationTestController.js';
import Business from '../models/Business.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GooglePostWeeklyGeneration from '../models/GooglePostWeeklyGeneration.js';
import GooglePostManualTestGeneration from '../models/GooglePostManualTestGeneration.js';
import ContentDraft from '../models/ContentDraft.js';
import GoogleDriveMedia from '../models/GoogleDriveMedia.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import { DEVELOPMENT_WEEKLY_AUTOMATION_TEST_ENV, isDevelopmentWeeklyAutomationTestAuthorized } from '../config/development.js';

const requireAdminOrOwner = (req, res, next) => req.tenant?.role === 'business_owner' || req.tenant?.role === 'administrator'
  ? next()
  : res.status(403).json({ error: 'Administrator access is required.', code: 'admin_required' });

export default function createGooglePostGenerationRoutes(jwtConfig, gemini, googleConfig, openAIConfig) {
  const r = Router();
  const connectionService = googleConfig && createGoogleConnectionService(googleConfig);
  const contextLoader = createGooglePostProfileContextLoader({ connectionService, profileClient: googleBusinessProfileClient });
  const keywordContextLoader = createGooglePostKeywordContextLoader({ connectionService, performanceClient: googlePerformanceClient });
  const driveMediaService = connectionService && createGoogleDriveMediaService({ connectionService });
  const assetService = driveMediaService && createGoogleDriveMediaAssetService({ connectionService });
  const brandingLoader = assetService ? createWorkspaceBrandingService({ assetService }).loadForGeneration : null;
  const imageGenerator = createOpenAIImageGenerationService({ config: openAIConfig });
  const generationService = createGooglePostGenerationService({ gemini, businessContextLoader: contextLoader, keywordContextLoader, imageGenerator, driveMediaService, brandingLoader, settingsModel: WorkspaceAISettings, usageModel: AIGenerationUsage, generationLimits: openAIConfig });
  const c = createGooglePostGenerationController(gemini, contextLoader, { keywordContextLoader, service: generationService });
  const manualWeeklyTest = createGooglePostManualWeeklyTestController({ service: generationService });
  const developmentWeeklyAutomationTest = createGooglePostManualWeeklyTestController({
    service: generationService,
    businessModel: Business,
    ownerOnly: true,
    enabled: () => process.env.NODE_ENV === 'development' && process.env[DEVELOPMENT_WEEKLY_AUTOMATION_TEST_ENV] === 'true',
    isAuthorized: isDevelopmentWeeklyAutomationTestAuthorized,
  });
  const productionWeeklyAutomationTest = createGooglePostWeeklyAutomationTestController({ settingsModel: GooglePostAutomationSettings, businessModel: Business });
  const recovery = createGooglePostWeeklyRecoveryController({ settingsModel: GooglePostAutomationSettings, businessModel: Business, linkModel: GoogleLocationLink, weeklyModel: GooglePostWeeklyGeneration, manualModel: GooglePostManualTestGeneration, draftModel: ContentDraft, mediaModel: GoogleDriveMedia, operationModel: GooglePostPublicationOperation });
  const d = createGooglePostDraftController(gemini, { keywordContextLoader, service: generationService });
  const g = createGooglePostDraftGetController();

  r.use(requireAuth(jwtConfig), requireTenantAccess({ getBusinessId: (req) => req.query.businessId || req.body?.businessId }));
  r.post('/generate', c.generate);
  r.post('/generate-test', c.test);
  r.post('/generate-weekly-test', requireAdminOrOwner, manualWeeklyTest);
  r.post('/run-weekly-automation-test', developmentWeeklyAutomationTest);
  r.post('/run-production-weekly-automation-test', productionWeeklyAutomationTest);
  r.post('/weekly', requireAdminOrOwner, c.weekly);
  r.post('/weekly-recovery/dec-31-2026', requireAdminOrOwner, recovery);
  r.post('/drafts', d.create);
  r.get('/drafts', d.list);
  r.get('/drafts/:id', g);
  r.patch('/drafts/:id', d.update);
  r.post('/drafts/:id/regenerate', requireAdminOrOwner, d.regenerate);
  r.post('/drafts/:id/approve', requireAdminOrOwner, d.approve);
  r.post('/drafts/:id/reject', requireAdminOrOwner, d.reject);
  return r;
}
