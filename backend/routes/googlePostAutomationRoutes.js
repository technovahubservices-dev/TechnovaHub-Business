import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { createGooglePostAutomationController } from '../controllers/googlePostAutomationController.js';
import { createWorkspaceBrandingController } from '../controllers/workspaceBrandingController.js';
import multer from 'multer';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';
import { createGoogleDriveMediaAssetService } from '../services/googleDriveMediaAssetService.js';
export default function createGooglePostAutomationRoutes(jwtConfig, googleConfig){
  const r = Router();
  const c = createGooglePostAutomationController();
  const connectionService = googleConfig ? createGoogleConnectionService(googleConfig) : null;
  const assetService = connectionService ? createGoogleDriveMediaAssetService({ connectionService }) : null;
  const branding = createWorkspaceBrandingController({ assetService });
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }).single('logo');
  const parseUpload = (req, res, next) => upload(req, res, (error) => error ? res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'Logo must be no larger than 5 MB.' : 'Invalid logo upload.', code: error.code || 'branding_logo_invalid' }) : next());
  r.use(requireAuth(jwtConfig), requireTenantAccess({ getBusinessId: (req) => req.query.businessId || req.body?.businessId || req.user.activeWorkspace }));
  r.get('/settings', c.get); r.patch('/settings', c.update); r.post('/settings/consent', c.consent); r.post('/settings/revoke', c.revoke); r.get('/operations', c.operations);
  r.get('/branding', branding.get); r.patch('/branding', parseUpload, branding.update); r.delete('/branding/logo', branding.removeLogo);
  return r;
}
