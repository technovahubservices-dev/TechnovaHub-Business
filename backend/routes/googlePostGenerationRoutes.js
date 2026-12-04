import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { createGooglePostGenerationController } from '../controllers/googlePostGenerationController.js';
import { createGooglePostDraftController } from '../controllers/googlePostDraftController.js';
import { createGooglePostDraftGetController } from '../controllers/googlePostDraftGetController.js';
export default function createGooglePostGenerationRoutes(jwtConfig, gemini){const r=Router(),c=createGooglePostGenerationController(gemini),d=createGooglePostDraftController(gemini),g=createGooglePostDraftGetController();r.use(requireAuth(jwtConfig),requireTenantAccess({getBusinessId:req=>req.query.businessId||req.body?.businessId}));r.post('/generate',c.generate);r.post('/weekly',c.weekly);r.get('/drafts',d.list);r.get('/drafts/:id',g);r.patch('/drafts/:id',d.update);r.post('/drafts/:id/regenerate',d.regenerate);r.post('/drafts/:id/approve',d.approve);r.post('/drafts/:id/reject',d.reject);return r;}
