import { Router } from 'express';
import { createMcpAuth } from '../middleware/mcpAuthMiddleware.js';
import { createMcpMediaController } from '../controllers/mcpMediaController.js';
import { uploadSingle } from './googleDriveMediaRoutes.js';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';

export default function createMcpRoutes({ oauthService, googleConfig }) {
  const router = Router();
  const connectionService = googleConfig ? createGoogleConnectionService(googleConfig) : null;
  const controller = createMcpMediaController({ connectionService });
  const auth = createMcpAuth(oauthService);
  router.get('/auth/session', auth, controller.session);
  router.post('/google-post-media/single', auth, uploadSingle, controller.uploadSingle);
  return router;
}
