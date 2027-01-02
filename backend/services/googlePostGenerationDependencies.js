import { createGoogleConnectionService } from './googleConnectionService.js';
import { googleBusinessProfileClient } from './googleBusinessProfileClient.js';
import { googlePerformanceClient } from './googlePerformanceClient.js';
import { createGoogleDriveMediaService } from './googleDriveMediaService.js';
import { createGoogleDriveMediaAssetService } from './googleDriveMediaAssetService.js';
import { createOpenAIImageGenerationService } from './openaiImageGenerationService.js';
import { createWorkspaceBrandingService } from './workspaceBrandingService.js';
import { createGooglePostKeywordContextLoader, createGooglePostProfileContextLoader } from './googlePostGenerationService.js';

// Shared by the worker, normal Google Post routes, and the isolated Creative
// Testing route so all three use the same verified context and provider setup.
export function createGooglePostGenerationDependencies({ gemini, googleConfig, openAIConfig, connectionService: suppliedConnectionService, imageGenerator: suppliedImageGenerator, driveMediaService: suppliedDriveMediaService, brandingLoader: suppliedBrandingLoader } = {}) {
  const connectionService = suppliedConnectionService || (googleConfig ? createGoogleConnectionService(googleConfig) : null);
  const imageGenerator = suppliedImageGenerator || createOpenAIImageGenerationService({ config: openAIConfig });
  const driveMediaService = suppliedDriveMediaService || (connectionService ? createGoogleDriveMediaService({ connectionService }) : null);
  const assetService = connectionService ? createGoogleDriveMediaAssetService({ connectionService }) : null;
  const brandingLoader = suppliedBrandingLoader || (assetService ? createWorkspaceBrandingService({ assetService }).loadForGeneration : null);
  return {
    gemini,
    connectionService,
    imageGenerator,
    driveMediaService,
    brandingLoader,
    businessContextLoader: createGooglePostProfileContextLoader({ connectionService, profileClient: googleBusinessProfileClient }),
    keywordContextLoader: createGooglePostKeywordContextLoader({ connectionService, performanceClient: googlePerformanceClient }),
  };
}
