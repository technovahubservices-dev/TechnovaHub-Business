import { Router } from 'express';
import os from 'node:os';
import fs from 'node:fs';
import multer from 'multer';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';
import { createGoogleDriveMediaController } from '../controllers/googleDriveMediaController.js';

const directory = `${os.tmpdir()}/technovahub-drive-media`;
fs.mkdirSync(directory, { recursive: true });
const upload = multer({ storage: multer.diskStorage({ destination: directory, filename: (_req, file, cb) => cb(null, `${Date.now()}-${Math.random().toString(16).slice(2)}-${file.originalname.replace(/[^A-Za-z0-9._-]/g, '_')}`) }), limits: { files: 50, fileSize: 10 * 1024 * 1024 } });
const uploadFiles = (req, res, next) => upload.array('files', 50)(req, res, (error) => {
  if (!error) return next();
  for (const file of req.files || []) fs.rmSync(file.path, { force: true });
  return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'Each image must be 10 MB or smaller.' : 'The image upload could not be processed.', code: error.code === 'LIMIT_FILE_SIZE' ? 'media_file_too_large' : 'media_upload_invalid' });
});

export default function createGoogleDriveMediaRoutes(jwtConfig, googleConfig) {
  const router = Router();
  const connectionService = googleConfig ? createGoogleConnectionService(googleConfig) : null;
  const controller = createGoogleDriveMediaController({ connectionService });
  router.get('/proxy/:token', controller.proxy);
  router.use(requireAuth(jwtConfig), requireTenantAccess({ getBusinessId: (req) => req.query.businessId || req.body?.businessId }));
  router.get('/', controller.list);
  router.post('/batch', uploadFiles, controller.upload);
  return router;
}
