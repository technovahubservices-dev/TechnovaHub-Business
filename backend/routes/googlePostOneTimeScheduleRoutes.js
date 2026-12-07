import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { createGooglePostOneTimeScheduleController } from '../controllers/googlePostOneTimeScheduleController.js';

export default function createGooglePostOneTimeScheduleRoutes(jwtConfig) { const r = Router(); const c = createGooglePostOneTimeScheduleController(); r.use(requireAuth(jwtConfig), requireTenantAccess({ getBusinessId: (req) => req.query.businessId || req.body?.businessId })); r.post('/', c.create); r.get('/', c.list); r.post('/:id/cancel', c.cancel); r.post('/:id/reschedule', c.reschedule); return r; }
