import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireWorkspaceAccess } from '../services/workspaceAuthorization.js';
import { createReviewReplyDiagnosticController } from '../controllers/reviewReplyDiagnosticController.js';

export default function createReviewReplyDiagnosticRoutes(jwtConfig) {
  const router = Router();
  router.use(requireAuth(jwtConfig), requireWorkspaceAccess({ ownerOnly: true, getWorkspaceId: (req) => req.user.activeWorkspace }));
  router.get('/automatic-state', createReviewReplyDiagnosticController().automaticState);
  return router;
}
