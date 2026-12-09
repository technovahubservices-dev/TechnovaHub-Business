import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireActiveWorkspace } from '../middleware/workspaceDataMiddleware.js';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';
import { createGoogleProfileOnboardingController } from '../controllers/googleProfileOnboardingController.js';

export default function createGoogleProfileOnboardingRoutes(jwtConfig, googleConfig) {
  const router = Router();
  const controller = createGoogleProfileOnboardingController({ connectionService: googleConfig ? createGoogleConnectionService(googleConfig) : null, profileClient: googleBusinessProfileClient });
  router.use(requireAuth(jwtConfig), requireActiveWorkspace);
  router.get('/accounts', controller.accounts);
  router.get('/categories', controller.categories);
  router.get('/links', controller.links);
  router.post('/matching-diagnostic', controller.matchingDiagnostic);
  router.post('/', controller.create);
  router.get('/:id', controller.get);
  router.post('/:id/verification', controller.verification);
  router.post('/:id/verification/options', controller.options);
  router.post('/:id/verification/start', controller.startVerification);
  router.post('/:id/verification/complete', controller.completeVerification);
  return router;
}
