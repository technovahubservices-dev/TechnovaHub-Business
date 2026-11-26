import { Router } from 'express';
import { createAuthController } from '../controllers/authController.js';
import { requireAuth } from '../middleware/authMiddleware.js';

export default function createAuthRoutes(jwtConfig) {
  const router = Router();
  const { register, login, me } = createAuthController(jwtConfig);

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.post('/register', register);
  router.post('/login', login);
  router.get('/me', requireAuth(jwtConfig), me);

  return router;
}
