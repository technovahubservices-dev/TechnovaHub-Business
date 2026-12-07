import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireActiveWorkspace } from '../middleware/workspaceDataMiddleware.js';
import { createBusinessCatalogController } from '../controllers/businessCatalogController.js';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';

export default function createBusinessCatalogRoutes(jwtConfig, googleConfig) {
  const router = Router();
  const controller = createBusinessCatalogController(undefined, { connectionService: googleConfig ? createGoogleConnectionService(googleConfig) : null });
  router.use(requireAuth(jwtConfig), requireActiveWorkspace);
  router.get('/', controller.list);
  router.get('/google-locations', controller.googleLocations);
  router.post('/', controller.create);
  router.patch('/:id', controller.update);
  router.delete('/:id', controller.remove);
  router.post('/:id/sync-google', controller.syncGoogle);
  return router;
}
