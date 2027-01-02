import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer, STATUS_CODES } from 'node:http';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import cookieParser from 'cookie-parser';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { BRANDING } from './config/branding.js';
import { beginDatabaseInitialization, connectDatabase, disconnectDatabase, markDatabaseInitializationComplete, markDatabaseInitializationFailed, shouldRetryDatabaseInitialization, waitForDatabase } from './config/db.js';
import { readGoogleConfig } from './config/google.js';
import { readMetaConfig } from './config/meta.js';
import { readAiConfig } from './config/ai.js';
import { readOpenAIConfig } from './config/openai.js';
import { createGeminiService } from './services/geminiService.js';
import { readJwtConfig } from './config/jwt.js';
import { readMcpOAuthConfig } from './config/mcpOAuth.js';
import Business from './models/Business.js';
import SeoAuditSchedule from './models/SeoAuditSchedule.js';
import GoogleConnection from './models/GoogleConnection.js';
import User from './models/User.js';
import createAuthRoutes from './routes/authRoutes.js';
import createGoogleRoutes from './routes/googleRoutes.js';
import createAiRoutes from './routes/aiRoutes.js';
import healthRoutes from './routes/healthRoutes.js';
import createWorkspaceRoutes from './routes/workspaceRoutes.js';
import createContentRoutes from './routes/contentRoutes.js';
import createBusinessCatalogRoutes from './routes/businessCatalogRoutes.js';
import createManagementRoutes from './routes/managementRoutes.js';
import createSeoRoutes from './routes/seoRoutes.js';
import createSeoScheduleRoutes from './routes/seoScheduleRoutes.js';
import createReportRoutes from './routes/reportRoutes.js';
import createAttributesRoutes from './routes/attributesRoutes.js';
import createGoogleProfileOnboardingRoutes from './routes/googleProfileOnboardingRoutes.js';
import createChecklistRoutes from './routes/checklistRoutes.js';
import createRestaurantRetailRoutes from './routes/restaurantRetailRoutes.js';
import createMediaRoutes from './routes/mediaRoutes.js';
import createNotificationRoutes from './routes/notificationRoutes.js';
import createReviewReplyRoutes from './routes/reviewReplyRoutes.js';
import createAISettingsRoutes from './routes/aiSettingsRoutes.js';
import createGooglePostAutomationRoutes from './routes/googlePostAutomationRoutes.js';
import { installProcessStreamGuards } from './services/processStreamGuard.js';
import createGooglePostGenerationRoutes from './routes/googlePostGenerationRoutes.js';
import createDevelopmentCreativeTestingRoutes from './routes/developmentCreativeTestingRoutes.js';
import { isPromotionalImageTestEnabled } from './config/development.js';
import createGooglePostSchedulingRoutes from './routes/googlePostSchedulingRoutes.js';
import createGooglePostOneTimeScheduleRoutes from './routes/googlePostOneTimeScheduleRoutes.js';
import createGoogleDriveMediaRoutes from './routes/googleDriveMediaRoutes.js';
import createOAuthRoutes from './routes/oauthRoutes.js';
import createMcpRoutes from './routes/mcpRoutes.js';
import { createOAuthService } from './services/oauthService.js';
import OAuthClient from './models/OAuthClient.js';
import OAuthAuthorizationCode from './models/OAuthAuthorizationCode.js';
import OAuthAccessToken from './models/OAuthAccessToken.js';
import OAuthRefreshToken from './models/OAuthRefreshToken.js';
import { ensureGooglePostGenerationIndexes } from './services/googlePostGenerationService.js';
import { createGooglePostGenerationDependencies } from './services/googlePostGenerationDependencies.js';
import GooglePostWeeklyGeneration from './models/GooglePostWeeklyGeneration.js';
import GooglePostManualTestGeneration from './models/GooglePostManualTestGeneration.js';
import NotificationDeliveryFailure from './models/NotificationDeliveryFailure.js';
import createInstagramRoutes from './routes/instagramRoutes.js';
import InstagramConnection from './models/InstagramConnection.js';
import InstagramOAuthState from './models/InstagramOAuthState.js';
import InstagramPublication from './models/InstagramPublication.js';
import InstagramDataDeletionRequest from './models/InstagramDataDeletionRequest.js';
import GoogleDriveMedia from './models/GoogleDriveMedia.js';
import AIGenerationUsage from './models/AIGenerationUsage.js';

installProcessStreamGuards();

function readConfig() {
  const { error } = dotenv.config({
    path: fileURLToPath(new URL('./.env', import.meta.url)),
    quiet: true,
  });
  if (error && error.code !== 'ENOENT') {
    throw new Error('Unable to read backend .env.', { cause: error });
  }

  const mongoUri = process.env.MONGODB_URI?.trim();
  if (!mongoUri) {
    throw new Error('MONGODB_URI is required. Set it in backend .env or in the environment.');
  }

  const port = Number(process.env.PORT ?? 5000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  const clientValue = process.env.CLIENT_URL?.trim() ?? '';
  const clientUrl = URL.canParse(clientValue) ? new URL(clientValue) : null;
  if (!clientUrl || !['http:', 'https:'].includes(clientUrl.protocol) ||
      clientUrl.href !== `${clientUrl.origin}/`) {
    throw new Error('CLIENT_URL must be a single HTTP or HTTPS origin, such as http://localhost:5173.');
  }

  return { mongoUri, port, clientOrigin: clientUrl.origin, jwtConfig: readJwtConfig(), googleConfig: readGoogleConfig(), metaConfig: readMetaConfig(), aiConfig: readAiConfig(), openAIConfig: readOpenAIConfig(), mcpOAuthConfig: readMcpOAuthConfig() };
}

const app = express();
const server = createServer(app);
app.use((req, res, next) => {
  const supplied = String(req.get('x-request-id') || '').trim();
  const requestId = /^[A-Za-z0-9._:-]{1,100}$/.test(supplied) ? supplied : randomUUID();
  req.id = requestId;
  res.setHeader('x-request-id', requestId);
  const isCreativeTesting = req.path === '/api/creative-testing/generate';
  if (isCreativeTesting) {
    console.info('Creative Testing request received', { requestId, method: req.method, path: req.path });
    res.once('finish', () => console.info('Creative Testing request completed', { requestId, status: res.statusCode }));
  }
  return next();
});
let shuttingDown = false;
let databaseInitializationPromise;
let databaseRetryTimer;
const databaseRetryDelayMs = 10_000;

async function requireDatabaseReadiness(_req, res, next) {
  if (await waitForDatabase()) return next();
  return res.status(503).json({
    error: 'Authentication service is warming up. Please try again.',
    code: 'database_not_ready',
  });
}

function databaseFailureDetails(error) {
  return {
    errorName: error?.name,
    code: error?.code ?? 'database_initialization_failed',
    errorMessage: String(error?.message ?? 'Database initialization failed.')
      .replace(/(?:mongodb(?:\+srv)?|redis(?:s)?):\/\/[^\s]+/gi, '[connection-redacted]')
      .replace(/(?:bearer\s+|(?:api[_-]?key|token|secret|password)[=:]?)[^\s]+/gi, '[redacted]')
      .slice(0, 240),
  };
}

async function initializeDatabaseWithRetry({ mongoUri, googleConfig, mcpOAuthConfig }) {
  if (shuttingDown) return;
  beginDatabaseInitialization();
  try {
    await connectDatabase(mongoUri);
    await ensureGooglePostGenerationIndexes();
    await Promise.all([User.init(), Business.init(), SeoAuditSchedule.init()]);
    await Promise.all([InstagramConnection.init(), InstagramOAuthState.init(), InstagramPublication.init(), InstagramDataDeletionRequest.init()]);
    if (googleConfig) {
      await GoogleConnection.createCollection();
      await GoogleConnection.createIndexes();
    }
    await Promise.all([GoogleDriveMedia.init(), AIGenerationUsage.init(), GooglePostWeeklyGeneration.init(), GooglePostManualTestGeneration.init(), NotificationDeliveryFailure.init()]);
    if (mcpOAuthConfig?.enabled) {
      await Promise.all([OAuthClient.init(), OAuthAuthorizationCode.init(), OAuthAccessToken.init(), OAuthRefreshToken.init()]);
    }
    markDatabaseInitializationComplete();
    console.info('Database initialization completed');
  } catch (error) {
    markDatabaseInitializationFailed();
    const retryable = shouldRetryDatabaseInitialization(error);
    console.error('Database initialization failed; API remains available in degraded mode', {
      ...databaseFailureDetails(error),
      retryable,
      retryInMs: retryable ? databaseRetryDelayMs : undefined,
      manualMigrationRequired: retryable ? undefined : true,
    });
    if (retryable && !shuttingDown && !databaseRetryTimer) {
      databaseRetryTimer = setTimeout(() => {
        databaseRetryTimer = undefined;
        databaseInitializationPromise = initializeDatabaseWithRetry({ mongoUri, googleConfig, mcpOAuthConfig });
      }, databaseRetryDelayMs);
      databaseRetryTimer.unref?.();
    }
  }
}

async function start() {
  const { mongoUri, port, clientOrigin, jwtConfig, googleConfig, metaConfig, aiConfig, openAIConfig, mcpOAuthConfig } = readConfig();

  app.use(helmet());
  // Render terminates TLS and forwards one client request through its proxy.
  // Trusting exactly one hop lets Express/rate-limit use the real client IP
  // without accepting arbitrary X-Forwarded-For values.
  app.set('trust proxy', 1);
  app.use('/api/google', cors({ origin: [clientOrigin], credentials: true }));
  // Instagram OAuth starts cross-origin from the Vercel frontend and must be
  // allowed to persist the short-lived HttpOnly browser-binding cookie.
  app.use('/api/instagram', cors({ origin: [clientOrigin], credentials: true }));
  app.use('/api/oauth', cors({ origin: [clientOrigin], credentials: true }));
  app.use(cors({ origin: [clientOrigin] }));
  app.use(cookieParser());
  const draftStatusRequest = (req) => req.method === 'GET' && req.path === '/review-replies/location';
  app.use('/api', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 100,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: draftStatusRequest,
    message: { error: 'Too many requests. Try again later.' },
  }));
  app.use('/api', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 360,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: (req) => !draftStatusRequest(req),
    message: { error: 'Too many draft status requests. Try again later.' },
  }));
  app.use(express.json({ limit: '100kb' }));
  app.use(express.urlencoded({ extended: false, limit: '20kb' }));
  const oauthService = createOAuthService({ config: mcpOAuthConfig });
  app.get('/.well-known/oauth-authorization-server', (req, res) => {
    if (!oauthService) return res.status(404).json({ error: 'OAuth is disabled.' });
    return res.json({ issuer: mcpOAuthConfig.issuer, authorization_endpoint: `${mcpOAuthConfig.issuer}/api/oauth/authorize`, token_endpoint: `${mcpOAuthConfig.issuer}/api/oauth/token`, revocation_endpoint: `${mcpOAuthConfig.issuer}/api/oauth/revoke`, response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], scopes_supported: ['gmbot:media.upload'], token_endpoint_auth_methods_supported: ['none'] });
  });
  app.get('/.well-known/oauth-protected-resource', (req, res) => {
    if (!oauthService) return res.status(404).json({ error: 'OAuth is disabled.' });
    return res.json({ resource: mcpOAuthConfig.resourceUri, authorization_servers: [mcpOAuthConfig.issuer], scopes_supported: ['gmbot:media.upload'], bearer_methods_supported: ['header'] });
  });
  app.get('/.well-known/oauth-protected-resource/mcp', (req, res) => {
    if (!oauthService) return res.status(404).json({ error: 'OAuth is disabled.' });
    return res.json({ resource: mcpOAuthConfig.resourceUri, authorization_servers: [mcpOAuthConfig.issuer], scopes_supported: ['gmbot:media.upload'], bearer_methods_supported: ['header'] });
  });
  app.use('/api/oauth', createOAuthRoutes({ oauthService, config: mcpOAuthConfig, clientOrigin, jwtConfig }));
  app.use('/api/mcp', createMcpRoutes({ oauthService, googleConfig }));
  app.use('/api', healthRoutes);
  app.use('/api/auth', requireDatabaseReadiness, createAuthRoutes(jwtConfig));
  app.use('/api/workspaces', createWorkspaceRoutes(jwtConfig));
  app.use('/api/content', createContentRoutes(jwtConfig));
  app.use('/api/catalog', createBusinessCatalogRoutes(jwtConfig, googleConfig));
  app.use('/api/management', createManagementRoutes(jwtConfig));
  app.use('/api/seo', createSeoRoutes(jwtConfig));
  app.use('/api/seo/schedules', createSeoScheduleRoutes(jwtConfig));
  app.use('/api/reports', createReportRoutes(jwtConfig, googleConfig));
  app.use('/api/attributes', createAttributesRoutes(jwtConfig, googleConfig));
  app.use('/api/google-profile-onboarding', createGoogleProfileOnboardingRoutes(jwtConfig, googleConfig));
  app.use('/api/checklist', createChecklistRoutes(jwtConfig));
  app.use('/api/restaurant-retail', createRestaurantRetailRoutes(jwtConfig));
  app.use('/api/media', createMediaRoutes(jwtConfig, googleConfig));
  app.use('/api/notifications', createNotificationRoutes(jwtConfig));
  app.use('/api/review-replies', createReviewReplyRoutes(jwtConfig, googleConfig));
  app.use('/api/ai', createAiRoutes(jwtConfig, aiConfig, googleConfig));
  app.use('/api/ai-settings', createAISettingsRoutes(jwtConfig));
  app.use('/api/google-post-automation', createGooglePostAutomationRoutes(jwtConfig, googleConfig));
  app.use('/api/google-post-generation', createGooglePostGenerationRoutes(jwtConfig, createGeminiService(aiConfig), googleConfig, openAIConfig));
  const creativeTestingEnabled = isPromotionalImageTestEnabled(process.env);
  console.info('Creative Testing route registration', {
    enabled: creativeTestingEnabled,
    nodeEnv: process.env.NODE_ENV,
    developmentFlag: process.env.TECHNOVAHUB_DEV_PROMOTIONAL_IMAGE_TEST === 'true',
    productionFlag: process.env.TECHNOVAHUB_PROD_PROMOTIONAL_IMAGE_TEST === 'true',
  });
  if (creativeTestingEnabled) {
    const creativeGenerationDependencies = createGooglePostGenerationDependencies({ gemini: createGeminiService(aiConfig), googleConfig, openAIConfig });
    app.use('/api/creative-testing', createDevelopmentCreativeTestingRoutes(jwtConfig, { generationDependencies: creativeGenerationDependencies }));
  }
  app.use('/api/google-post-scheduling', createGooglePostSchedulingRoutes(jwtConfig, googleConfig, metaConfig));
  app.use('/api/google-post-one-time-schedules', createGooglePostOneTimeScheduleRoutes(jwtConfig));
  app.use('/api/google-post-media', createGoogleDriveMediaRoutes(jwtConfig, googleConfig));
  app.use('/api/google', createGoogleRoutes(jwtConfig, googleConfig, undefined, undefined, undefined, undefined, undefined, undefined, metaConfig));
  app.use('/api/instagram', createInstagramRoutes(jwtConfig, metaConfig, googleConfig));

  app.use((_req, res) => {
    res.status(404).json({ error: 'Route not found.' });
  });

  app.use((error, _req, res, next) => {
    if (res.headersSent) {
      return next(error);
    }

    const status = error.status;
    if (Number.isInteger(status) && status >= 400 && status < 500) {
      const message = error.type === 'entity.parse.failed' ? 'Invalid JSON body.' : STATUS_CODES[status];
      return res.status(status).json({ error: message ?? 'Request failed.' });
    }

    const details = { name: error.name, method: _req.method, route: _req.originalUrl };
    if (process.env.NODE_ENV !== 'production') {
      details.message = error.message;
      details.stack = error.stack;
    }
    console.error('Request failed', details);
    return res.status(500).json({ error: 'Internal server error.' });
  });

  // Start accepting health/readiness requests before MongoDB initialization.
  // This lets Render wake the service and lets the frontend distinguish a
  // warming service from a failed authentication request.
  server.on('error', (error) => {
    console.error('HTTP server error', { code: error.code, name: error.name, stackLocation: typeof error.stack === 'string' ? error.stack.split('\n')[1]?.trim() : undefined });
    if (server.listening) void shutdown('HTTP server error', 1);
  });
  server.listen(port);
  await once(server, 'listening');
  console.info(`${BRANDING.displayName} API listening on port ${port}`);

  databaseInitializationPromise = initializeDatabaseWithRetry({ mongoUri, googleConfig, mcpOAuthConfig });
  await databaseInitializationPromise;
  if (shuttingDown) {
    return;
  }

}

async function shutdown(reason, exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  process.exitCode = exitCode;
  console.info(`Shutting down (${reason})`);
  if (databaseRetryTimer) {
    clearTimeout(databaseRetryTimer);
    databaseRetryTimer = undefined;
  }

  const deadline = setTimeout(() => {
    console.error('Shutdown timed out.');
    process.exit(1);
  }, 10_000);
  deadline.unref();

  try {
    await startup.catch(() => {});
    await databaseInitializationPromise?.catch(() => {});
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  } catch (error) {
    console.error('HTTP shutdown failed', { code: error.code });
    process.exitCode = 1;
  } finally {
    try {
      await disconnectDatabase();
    } catch (error) {
      console.error('MongoDB shutdown failed', { name: error.name });
      process.exitCode = 1;
    }
    // Keep the deadline armed if a resource failed to close.
    if (!process.exitCode) {
      clearTimeout(deadline);
    }
  }
}

const startup = start();
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
startup.catch((error) => {
  if (!shuttingDown) {
    console.error(`Startup failed. ${error.message}`);
    void shutdown('startup failure', 1);
  }
});
