import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { createOAuthController } from '../controllers/oauthController.js';

export default function createOAuthRoutes({ oauthService, config, clientOrigin, jwtConfig }) {
  const router = Router();
  const controller = createOAuthController({ oauthService, config, clientOrigin });
  router.get('/authorize', controller.authorize);
  router.post('/authorize/approve', requireAuth(jwtConfig), controller.approve);
  router.post('/token', controller.token);
  router.post('/revoke', controller.revoke);
  return router;
}
