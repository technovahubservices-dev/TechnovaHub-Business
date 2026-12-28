import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { createGooglePostOneTimeScheduleController } from '../controllers/googlePostOneTimeScheduleController.js';

const requireAdminOrOwner = (req, res, next) => req.tenant?.role === 'business_owner' || req.tenant?.role === 'administrator' ? next() : res.status(403).json({ error: 'Administrator access is required.', code: 'admin_required' });
export default function createGooglePostOneTimeScheduleRoutes(jwtConfig) { const r = Router(); const c = createGooglePostOneTimeScheduleController(); r.use(requireAuth(jwtConfig), requireTenantAccess({ getBusinessId: (req) => req.query.businessId || req.body?.businessId })); r.post('/', requireAdminOrOwner, c.create); r.get('/', c.list); r.post('/:id/cancel', requireAdminOrOwner, c.cancel); r.post('/:id/reschedule', requireAdminOrOwner, c.reschedule); return r; }
