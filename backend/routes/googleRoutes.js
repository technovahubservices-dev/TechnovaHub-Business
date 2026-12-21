import cookieParser from 'cookie-parser';
import multer from 'multer';
import { Router } from 'express';
import { createGoogleController } from '../controllers/googleController.js';
import { createGoogleDirectoryController } from '../controllers/googleDirectoryController.js';
import { createGooglePostsController, listPostBusinesses } from '../controllers/googlePostsController.js';
import { createGoogleReviewsController } from '../controllers/googleReviewsController.js';
import { createGooglePhotosController } from '../controllers/googlePhotosController.js';
import { createGoogleProfileController } from '../controllers/googleProfileController.js';
import { createGoogleAnalyticsController } from '../controllers/googleAnalyticsController.js';
import { createGoogleReviewSyncController, createGoogleReviewSyncOneController } from '../controllers/googleReviewSyncController.js';
import { createGoogleReviewSyncHistoryController } from '../controllers/googleReviewSyncHistoryController.js';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { createInstagramConnectionService } from '../services/instagramConnectionService.js';
import { createInstagramDriveMediaService } from '../services/instagramDriveMediaService.js';
import { createGoogleInstagramCrossPublishService } from '../services/googleInstagramCrossPublishService.js';

function disabled(_req, res) {
  return res.status(503).json({ error: 'Google OAuth is not configured.' });
}

export default function createGoogleRoutes(jwtConfig, googleConfig, googleClient, profileClient, postsClient, reviewsClient, photosClient, analyticsClient, metaConfig) {
  const router = Router();
  const authenticate = requireAuth(jwtConfig);
  const connection = googleConfig && createGoogleConnectionService(googleConfig, googleClient);
  const controller = connection && createGoogleController(googleConfig, connection);
  const directory = connection && createGoogleDirectoryController(connection, profileClient);
  const instagramConnection = metaConfig?.enabled ? createInstagramConnectionService({ config: metaConfig }) : null;
  const instagramDriveMedia = connection && createInstagramDriveMediaService({ connectionService: connection });
  const crossPublisher = instagramConnection && instagramDriveMedia
    ? createGoogleInstagramCrossPublishService({ driveMediaService: instagramDriveMedia })
    : null;
  const posts = connection && createGooglePostsController(connection, profileClient, postsClient, crossPublisher);
  const reviews = connection && createGoogleReviewsController(connection, reviewsClient);
  const reviewSync = connection && createGoogleReviewSyncController(connection, reviewsClient);
  const reviewSyncOne = connection && createGoogleReviewSyncOneController(connection, reviewsClient);
  const syncHistory = createGoogleReviewSyncHistoryController();
  const photos = connection && createGooglePhotosController(connection, photosClient);
  const profile = connection && createGoogleProfileController(connection, profileClient);
  const analytics = connection && createGoogleAnalyticsController(connection, analyticsClient);
  const storage = multer.diskStorage({ destination: (_req, _file, cb) => cb(null, os.tmpdir()), filename: (_req, file, cb) => cb(null, `technovahub-media-${crypto.randomUUID()}${path.extname(file.originalname || '')}`) });
  const upload = multer({ storage, limits: { fileSize: 75 * 1024 * 1024, files: 1, fields: 2, parts: 3 } }).single('file');
  const parsePhoto = (req, res, next) => upload(req, res, (error) => {
    if (error) {
      if (req.file?.path) void unlink(req.file.path).catch(() => {});
      return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'Media must be no larger than 75 MB.' : 'Invalid multipart upload.' });
    }
    next();
  });
  const tenant = requireTenantAccess();
  const reviewsTenant = requireTenantAccess({ getBusinessId: (req) => req.query.businessId });
  const owner = requireTenantAccess({ ownerOnly: true });
  const location = '/businesses/:businessId/accounts/:accountId/locations/:locationId';

  router.use((_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  router.get('/connect', authenticate, controller?.connect ?? disabled);
  router.get('/callback', cookieParser(), controller?.callback ?? disabled);
  router.get('/status', authenticate, controller?.status ?? disabled);
  router.delete('/disconnect', authenticate, controller?.disconnect ?? disabled);
  router.get('/connections', authenticate, directory?.connections ?? disabled);
  router.get('/accounts', authenticate, directory?.accounts ?? disabled);
  router.get('/locations', authenticate, directory?.locations ?? disabled);
  router.get('/businesses', authenticate, listPostBusinesses);
  router.put(`${location}/link`, authenticate, owner, posts?.link ?? disabled);
  router.post(`${location}/relink`, authenticate, owner, posts?.relink ?? disabled);
  router.delete(`${location}/link`, authenticate, owner, posts?.unlink ?? disabled);
  router.get(`${location}/posts`, authenticate, tenant, posts?.list ?? disabled);
  router.get(location, authenticate, tenant, directory?.location ?? disabled);
  router.post(`${location}/posts`, authenticate, tenant, posts?.create ?? disabled);
  router.patch(`${location}/posts/:postId`, authenticate, tenant, posts?.update ?? disabled);
  router.delete(`${location}/posts/:postId`, authenticate, tenant, posts?.remove ?? disabled);
  router.get('/reviews', authenticate, reviewsTenant, reviews?.list ?? disabled);
  router.post('/reviews/sync', authenticate, reviewsTenant, reviewSync ?? disabled);
  router.post('/reviews/sync-one', authenticate, reviewsTenant, reviewSyncOne ?? disabled);
  router.get('/reviews/sync/history', authenticate, reviewsTenant, syncHistory.history);
  router.get('/reviews/sync/status', authenticate, reviewsTenant, syncHistory.status);
  router.put('/reviews/:reviewId/reply', authenticate, reviewsTenant, reviews?.update ?? disabled);
  router.delete('/reviews/:reviewId/reply', authenticate, reviewsTenant, reviews?.delete ?? disabled);
  router.get('/photos', authenticate, reviewsTenant, photos?.list ?? disabled);
  router.get('/photos/customers', authenticate, reviewsTenant, photos?.customers ?? disabled);
  router.post('/photos', authenticate, reviewsTenant, parsePhoto, photos?.upload ?? disabled);
  router.delete('/photos/:mediaId', authenticate, reviewsTenant, photos?.remove ?? disabled);
  router.patch('/photos/:mediaId', authenticate, reviewsTenant, photos?.update ?? disabled);
  router.patch(`${location}/profile`, authenticate, owner, profile?.update ?? disabled);
  router.get('/analytics/overview', authenticate, reviewsTenant, analytics?.overview ?? disabled);
  router.get('/analytics/timeseries', authenticate, reviewsTenant, analytics?.timeseries ?? disabled);
  router.get('/analytics/search-keywords', authenticate, reviewsTenant, analytics?.keywords ?? disabled);
  return router;
}
