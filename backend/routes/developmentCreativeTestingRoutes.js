import { Router } from 'express';
import { readFile } from 'node:fs/promises';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { runDevelopmentPromotionalImageGenerationTestScript } from '../scripts/runDevelopmentPromotionalImageGenerationTest.js';
import { createCreativeTestingStageLogger } from '../services/creativeTestingDiagnostics.js';

export function createDevelopmentCreativeTestingController({ runTest = runDevelopmentPromotionalImageGenerationTestScript, env = process.env, generationDependencies, logger = console } = {}) {
  let inFlight = false;
  return async (req, res) => {
    const requestId = String(req.id || '').slice(0, 100) || 'unassigned';
    logger.info?.('Creative Testing controller entered', { requestId });
    const respond = (status, payload) => {
      logger.info?.('Creative Testing controller exited', { requestId, status, code: payload?.code || 'success' });
      return res.status(status).json(payload);
    };
    const enabled = (env.NODE_ENV === 'development' && env.TECHNOVAHUB_DEV_PROMOTIONAL_IMAGE_TEST === 'true')
      || (env.NODE_ENV === 'production' && env.TECHNOVAHUB_PROD_PROMOTIONAL_IMAGE_TEST === 'true');
    if (!enabled) {
      return respond(404, { error: 'Creative testing is disabled.', code: 'creative_testing_disabled' });
    }
    const role = req.tenant?.role || req.user?.role;
    if (!['business_owner', 'administrator'].includes(role)) {
      return respond(403, { error: 'Administrator access is required.', code: 'admin_required' });
    }
    if (inFlight) return respond(409, { error: 'A creative test is already running.', code: 'creative_testing_in_flight' });
    inFlight = true;
    const stageLogger = createCreativeTestingStageLogger({ requestId: req.id });
    try {
      const result = await runTest({ env, request: req, generationDependencies, stageLogger });
      const media = result.media;
      const imageDataUrl = await stageLogger.run('final_image_response_serialization', async () => media?.localPath
        ? `data:${media.mimeType};base64,${(await readFile(media.localPath)).toString('base64')}`
        : null);
      return respond(result.deduplicated ? 200 : 201, {
        status: result.status,
        deduplicated: Boolean(result.deduplicated),
        slotKey: result.slotKey,
        caption: {
          title: result.draft?.title || '',
          content: result.draft?.content || '',
          suggestedCta: result.draft?.suggestedCta || null,
        },
        image: imageDataUrl ? { dataUrl: imageDataUrl, mimeType: media.mimeType, filename: media.filename } : null,
        safeguards: { draftStatus: result.draft?.status, approvalStatus: result.draft?.approvalStatus, publicationCreated: false, uploadedToGoogleDrive: false, scheduled: false, instagramAction: false },
      });
    } catch (error) {
      return respond(error.status || 502, { error: error.message || 'Creative test failed.', code: error.code || 'creative_testing_failed' });
    } finally {
      inFlight = false;
    }
  };
}

export default function createDevelopmentCreativeTestingRoutes(jwtConfig, options = {}) {
  const router = Router();
  const env = options.env || process.env;
  router.use(requireAuth(jwtConfig));
  router.use(requireTenantAccess({ getBusinessId: (req) => req.user?.activeWorkspace }));
  // TEMPORARY: remove this endpoint-specific rate limiter after the controlled live test.
  // Authentication, tenant validation, role authorization, and the concurrent-generation lock remain active.
  router.post('/generate', createDevelopmentCreativeTestingController({ ...options, env }));
  return router;
}
