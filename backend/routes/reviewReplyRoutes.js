import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireActiveWorkspace } from '../middleware/workspaceDataMiddleware.js';
import { createReviewReplyController } from '../controllers/reviewReplyController.js';
import { createGoogleConnectionService } from '../services/googleConnectionService.js';
import { publishReviewReply, ReviewReplyPublishError } from '../services/reviewReplyPublishingService.js';

export default function createReviewReplyRoutes(jwt, googleConfig) {
  const router = Router();
  const controller = createReviewReplyController();
  const connection = googleConfig && createGoogleConnectionService(googleConfig);

  router.use(requireAuth(jwt), requireActiveWorkspace);
  router.get('/', controller.list);
  router.get('/location', controller.locationState);
  router.post('/backfill', controller.backfill);
  router.get('/reset-generated/preview', controller.resetPreview);
  router.post('/reset-generated', controller.resetGenerated);
  router.post('/generate', controller.generate);
  router.patch('/:id', controller.update);
  router.post('/:id/approve', controller.approve);
  router.post('/:id/reject', controller.reject);

  const publish = (retry) => async (req, res) => {
    if (req.workspace.role !== 'business_owner') return res.status(403).json({ error: 'Workspace owner publishing is required.' });
    try {
      const draft = await publishReviewReply({
        draftId: req.params.id, workspaceId: req.workspace.workspace._id, userId: req.user._id, connection, retry,
      });
      return res.json({ draft });
    } catch (error) {
      if (error instanceof ReviewReplyPublishError) return res.status(error.status).json({ error: error.message, code: error.code });
      return res.status(502).json({ error: 'Google did not confirm the reply.' });
    }
  };
  router.post('/:id/publish', publish(false));
  router.post('/:id/retry', publish(true));
  return router;
}
