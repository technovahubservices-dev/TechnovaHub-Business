import { Router } from 'express';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import { rateLimit } from 'express-rate-limit';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireActiveWorkspace } from '../middleware/workspaceDataMiddleware.js';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';
import { createInstagramConnectionService } from '../services/instagramConnectionService.js';
import { createInstagramDriveMediaService } from '../services/instagramDriveMediaService.js';
import { createInstagramController } from '../controllers/instagramController.js';
import { createInstagramTokenDiagnosticController } from '../controllers/instagramTokenDiagnosticController.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 4, parts: 5 } }).single('file');

export default function createInstagramRoutes(jwtConfig, metaConfig, googleConfig) {
  const router = Router();
  const service = metaConfig?.enabled ? createInstagramConnectionService({ config: metaConfig }) : null;
  const googleConnectionService = googleConfig ? createGoogleConnectionService(googleConfig) : null;
  const driveMediaService = googleConnectionService ? createInstagramDriveMediaService({ connectionService: googleConnectionService }) : null;
  const controller = createInstagramController({ config: metaConfig, connectionService: service, driveMediaService });
  const tokenDiagnostic = metaConfig?.enabled
    ? createInstagramTokenDiagnosticController({ config: metaConfig })
    : controller.disabled;
  const auth = requireAuth(jwtConfig);
  const workspace = [auth, requireActiveWorkspace];
  const oauthLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many Instagram authorization attempts. Try again later.', code: 'instagram_rate_limited' } });
  const publishLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many Instagram publishing requests. Try again later.', code: 'instagram_rate_limited' } });
  const diagnosticLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many Instagram diagnostic requests. Try again later.', code: 'instagram_diagnostic_rate_limited' } });

  router.use((_req, res, next) => { res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); next(); });
  router.get('/oauth/callback', oauthLimiter, cookieParser(), controller.callback || controller.disabled);
  router.post('/deauthorize', controller.deauthorize || controller.disabled);
  router.post('/data-deletion', controller.dataDeletion || controller.disabled);
  router.get('/data-deletion/status', controller.dataDeletionStatus || controller.disabled);
  router.get('/status', ...workspace, controller.status || controller.disabled);
  router.post('/oauth/start', ...workspace, oauthLimiter, controller.start || controller.disabled);
  router.get('/account', ...workspace, controller.account || controller.disabled);
  router.get('/connection/diagnostic', ...workspace, diagnosticLimiter, (req, res, next) => ['business_owner', 'administrator'].includes(String(req.workspace?.role)) ? next() : res.status(403).json({ error: 'Owner or administrator access is required.', code: 'admin_required' }), tokenDiagnostic);
  router.get('/connection/accounts', ...workspace, controller.pendingAccounts || controller.disabled);
  router.post('/connection/select', ...workspace, controller.selectAccount || controller.disabled);
  router.delete('/connection', ...workspace, controller.disconnect || controller.disabled);
  router.delete('/connection/:id', ...workspace, controller.disconnect || controller.disabled);
  router.post('/media', ...workspace, (req, res, next) => upload(req, res, (error) => {
    if (error) return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'Image must be no larger than 5 MB.' : 'Invalid image upload.', code: error.code || 'image_upload_invalid' });
    return next();
  }), controller.uploadMedia || controller.disabled);
  router.post('/publications', ...workspace, publishLimiter, controller.createPublication || controller.disabled);
  router.post('/publish', ...workspace, publishLimiter, controller.createPublication || controller.disabled);
  router.post('/schedule', ...workspace, publishLimiter, controller.createPublication || controller.disabled);
  router.get('/publications', ...workspace, controller.history || controller.disabled);
  router.get('/publications/:id', ...workspace, controller.details || controller.disabled);
  router.post('/publications/:id/cancel', ...workspace, publishLimiter, controller.cancel || controller.disabled);
  router.delete('/disconnect', ...workspace, publishLimiter, controller.disconnect || controller.disabled);
  router.delete('/disconnect/:id', ...workspace, publishLimiter, controller.disconnect || controller.disabled);
  return router;
}
