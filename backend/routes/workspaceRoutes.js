import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireWorkspaceAccess } from '../services/workspaceAuthorization.js';
import { createWorkspaceController } from '../controllers/workspaceController.js';

export default function createWorkspaceRoutes(jwtConfig) {
  const router = Router(); const auth = requireAuth(jwtConfig); const controller = createWorkspaceController();
  router.get('/', auth, controller.list);
  router.post('/invitations/:token/accept', auth, controller.accept);
  router.get('/:workspaceId', auth, requireWorkspaceAccess(), controller.get);
  router.post('/:workspaceId/activate', auth, requireWorkspaceAccess(), controller.activate);
  router.get('/:workspaceId/members', auth, requireWorkspaceAccess(), controller.members);
  router.post('/:workspaceId/invitations', auth, requireWorkspaceAccess({ ownerOnly: true }), controller.invite);
  router.patch('/:workspaceId/members/:userId', auth, requireWorkspaceAccess({ ownerOnly: true }), controller.changeRole);
  router.delete('/:workspaceId/members/:userId', auth, requireWorkspaceAccess({ ownerOnly: true }), controller.removeMember);
  return router;
}
