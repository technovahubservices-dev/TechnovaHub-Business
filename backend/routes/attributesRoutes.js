import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireActiveWorkspace } from '../middleware/workspaceDataMiddleware.js';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';
import { createBusinessAttributesController } from '../controllers/businessAttributesController.js';

export default function createAttributesRoutes(jwtConfig, googleConfig) {
  const router = Router();
  const controller = createBusinessAttributesController(undefined, { connectionService: googleConfig ? createGoogleConnectionService(googleConfig) : null });
  router.use(requireAuth(jwtConfig), requireActiveWorkspace);
  router.get('/', controller.get);
  router.patch('/', controller.update);
  router.get('/google-locations', controller.googleLocations);
  router.get('/google', controller.google);
  router.post('/sync-google', controller.syncGoogle);
  return router;
}
