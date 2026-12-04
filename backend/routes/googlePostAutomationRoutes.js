import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { createGooglePostAutomationController } from '../controllers/googlePostAutomationController.js';
export default function createGooglePostAutomationRoutes(jwtConfig){ const r=Router(), c=createGooglePostAutomationController(); r.use(requireAuth(jwtConfig), requireTenantAccess({getBusinessId:req=>req.query.businessId||req.body?.businessId})); r.get('/settings',c.get); r.patch('/settings',c.update); r.post('/settings/consent',c.consent); r.post('/settings/revoke',c.revoke); r.get('/operations',c.operations); return r; }
