import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { createGooglePostGenerationController } from '../controllers/googlePostGenerationController.js';
import { createGooglePostDraftController } from '../controllers/googlePostDraftController.js';
import { createGooglePostDraftGetController } from '../controllers/googlePostDraftGetController.js';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';
import { createGooglePostKeywordContextLoader, createGooglePostProfileContextLoader } from '../services/googlePostGenerationService.js';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';
import { googlePerformanceClient } from '../services/googlePerformanceClient.js';
export default function createGooglePostGenerationRoutes(jwtConfig, gemini, googleConfig){const r=Router(),connectionService=googleConfig&&createGoogleConnectionService(googleConfig),contextLoader=createGooglePostProfileContextLoader({connectionService,profileClient:googleBusinessProfileClient}),keywordContextLoader=createGooglePostKeywordContextLoader({connectionService,performanceClient:googlePerformanceClient}),c=createGooglePostGenerationController(gemini,contextLoader,{keywordContextLoader}),d=createGooglePostDraftController(gemini,{keywordContextLoader}),g=createGooglePostDraftGetController();r.use(requireAuth(jwtConfig),requireTenantAccess({getBusinessId:req=>req.query.businessId||req.body?.businessId}));r.post('/generate',c.generate);r.post('/generate-test',c.test);r.post('/weekly',c.weekly);r.post('/drafts',d.create);r.get('/drafts',d.list);r.get('/drafts/:id',g);r.patch('/drafts/:id',d.update);r.post('/drafts/:id/regenerate',d.regenerate);r.post('/drafts/:id/approve',d.approve);r.post('/drafts/:id/reject',d.reject);return r;}
