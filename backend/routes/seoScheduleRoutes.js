import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireActiveWorkspace } from '../middleware/workspaceDataMiddleware.js';
import { requireWorkspaceRole } from '../services/workspaceAuthorization.js';
import { createSeoAuditScheduleController } from '../controllers/seoAuditScheduleController.js';

export default function createSeoScheduleRoutes(jwtConfig) {
  const router = Router();
  const admin = requireWorkspaceRole('administrator', { getWorkspaceId: (req) => req.user.activeWorkspace });
  const controller = createSeoAuditScheduleController();
  router.use(requireAuth(jwtConfig), requireActiveWorkspace);
  router.get('/', controller.list);
  router.post('/', admin, controller.create);
  router.patch('/:id', admin, controller.update);
  router.delete('/:id', admin, controller.remove);
  return router;
}

