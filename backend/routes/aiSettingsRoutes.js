import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireWorkspaceAccess } from '../services/workspaceAuthorization.js';
import { createAISettingsController } from '../controllers/aiSettingsController.js';

export default function createAISettingsRoutes(jwtConfig) {
  const router = Router(); const auth = requireAuth(jwtConfig); const controller = createAISettingsController();
  router.use(auth, requireWorkspaceAccess({ getWorkspaceId: (req) => req.user.activeWorkspace }));
  router.get('/review-replies', controller.get);
  router.get('/review-replies/publishing-status', controller.publishingStatus);
  router.put('/review-replies', controller.update);
  router.post('/review-replies/evaluate', controller.evaluate);
  router.post('/review-replies/process', controller.process);
  router.get('/review-replies/reviews/search', controller.searchReviews);
  return router;
}
