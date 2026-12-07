import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireActiveWorkspace } from '../middleware/workspaceDataMiddleware.js';
import { createBusinessCatalogController } from '../controllers/businessCatalogController.js';

export default function createBusinessCatalogRoutes(jwtConfig) {
  const router = Router();
  const controller = createBusinessCatalogController();
  router.use(requireAuth(jwtConfig), requireActiveWorkspace);
  router.get('/', controller.list);
  router.post('/', controller.create);
  router.patch('/:id', controller.update);
  router.delete('/:id', controller.remove);
  return router;
}
