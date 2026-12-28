import { Router } from 'express';
import os from 'node:os';
import fs from 'node:fs';
import multer from 'multer';
import { requireAuth } from '../middleware/authMiddleware.js';
import { defaultWorkspaceId, requireTenantAccess } from '../middleware/tenantMiddleware.js';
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
export const uploadSingle = (req, res, next) => upload.single('image')(req, res, (error) => {
  if (!error) return next();
  if (req.file?.path) fs.rmSync(req.file.path, { force: true });
  return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'The image must be 10 MB or smaller.' : 'The image upload could not be processed.', code: error.code === 'LIMIT_FILE_SIZE' ? 'media_file_too_large' : 'media_upload_invalid' });
});

export default function createGoogleDriveMediaRoutes(jwtConfig, googleConfig) {
  const router = Router();
  const connectionService = googleConfig ? createGoogleConnectionService(googleConfig) : null;
  const controller = createGoogleDriveMediaController({ connectionService });
  const resolveWorkspace = async (req, _res, next) => {
    if (!req.user.activeWorkspace) req.user.activeWorkspace = await defaultWorkspaceId(req.user._id);
    return next();
  };
  router.get('/proxy/:token', controller.proxy);
  router.use(requireAuth(jwtConfig), resolveWorkspace, requireTenantAccess({ getBusinessId: (req) => req.user.activeWorkspace }));
  router.get('/', controller.list);
  router.get('/pending', controller.pending);
  router.get('/library', controller.library);
  router.get('/available', controller.available);
  router.get('/preview/:id', controller.preview);
  router.post('/batch', uploadFiles, controller.upload);
  router.post('/single', uploadSingle, controller.uploadSingle);
  router.patch('/:id/approve', controller.approve);
  router.patch('/:id/reject', controller.reject);
  return router;
}
