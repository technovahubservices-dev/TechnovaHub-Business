import { Router } from 'express';
import { createAiController } from '../controllers/aiController.js';
import { requireAuth } from '../middleware/authMiddleware.js';

export default function createAiRoutes(jwtConfig, aiConfig) {
  const router = Router();
  router.post('/generate', requireAuth(jwtConfig), createAiController(aiConfig).generate);
  return router;
}
