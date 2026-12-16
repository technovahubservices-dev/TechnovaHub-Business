import { Router } from 'express';
import { createAiController } from '../controllers/aiController.js';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireActiveWorkspace } from '../middleware/workspaceDataMiddleware.js';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';
import { createGooglePostKeywordContextLoader } from '../services/googlePostGenerationService.js';
import { resolveGooglePostScope } from '../services/googlePostScope.js';
import { googlePerformanceClient } from '../services/googlePerformanceClient.js';

export default function createAiRoutes(jwtConfig, aiConfig, googleConfig) {
  const router = Router();
  const connectionService = googleConfig && createGoogleConnectionService(googleConfig);
  const keywordContextLoader = createGooglePostKeywordContextLoader({ connectionService, performanceClient: googlePerformanceClient });
  const controller = createAiController(aiConfig, undefined, { keywordContextLoader, resolveScope: resolveGooglePostScope });
  router.post('/generate', requireAuth(jwtConfig), requireActiveWorkspace, controller.generate);
  return router;
}
