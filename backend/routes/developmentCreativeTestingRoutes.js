import { Router } from 'express';
import { readFile } from 'node:fs/promises';
import { rateLimit } from 'express-rate-limit';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import { runDevelopmentPromotionalImageGenerationTestScript } from '../scripts/runDevelopmentPromotionalImageGenerationTest.js';

export const CREATIVE_TEST_RATE_LIMIT_VERSION = 'v2';

export function creativeTestingRateLimitKey(req, env = process.env) {
  const actor = String(req.user?._id || req.ip || 'unknown');
  const version = String(env.TECHNOVAHUB_PROD_PROMOTIONAL_IMAGE_TEST_RATE_LIMIT_VERSION || CREATIVE_TEST_RATE_LIMIT_VERSION);
  return `creative-testing:${version}:${actor}`;
}

export function createDevelopmentCreativeTestingController({ runTest = runDevelopmentPromotionalImageGenerationTestScript, env = process.env } = {}) {
  let inFlight = false;
  return async (req, res) => {
    const enabled = (env.NODE_ENV === 'development' && env.TECHNOVAHUB_DEV_PROMOTIONAL_IMAGE_TEST === 'true')
      || (env.NODE_ENV === 'production' && env.TECHNOVAHUB_PROD_PROMOTIONAL_IMAGE_TEST === 'true');
    if (!enabled) {
      return res.status(404).json({ error: 'Creative testing is disabled.', code: 'creative_testing_disabled' });
    }
    const role = req.tenant?.role || req.user?.role;
    if (!['business_owner', 'administrator'].includes(role)) {
      return res.status(403).json({ error: 'Administrator access is required.', code: 'admin_required' });
    }
    if (inFlight) return res.status(409).json({ error: 'A creative test is already running.', code: 'creative_testing_in_flight' });
    inFlight = true;
    try {
      const result = await runTest({ env });
      const media = result.media;
      const imageDataUrl = media?.localPath
        ? `data:${media.mimeType};base64,${(await readFile(media.localPath)).toString('base64')}`
        : null;
      return res.status(result.deduplicated ? 200 : 201).json({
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
      return res.status(error.status || 502).json({ error: error.message || 'Creative test failed.', code: error.code || 'creative_testing_failed' });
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
  router.post('/generate', rateLimit({ windowMs: 15 * 60 * 1000, limit: 1, keyGenerator: (req) => creativeTestingRateLimitKey(req, env), standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Creative testing is temporarily rate limited.', code: 'creative_testing_rate_limited' } }), createDevelopmentCreativeTestingController({ ...options, env }));
  return router;
}
