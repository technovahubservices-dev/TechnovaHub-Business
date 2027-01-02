import assert from 'node:assert/strict';
import test from 'node:test';
import { createGooglePostGenerationDependencies } from '../services/googlePostGenerationDependencies.js';

test('shared Google Post dependency factory exposes the worker context and branding loaders', () => {
  const connectionService = { withAccessToken: async () => ({ data: {} }) };
  const dependencies = createGooglePostGenerationDependencies({
    gemini: { generate: async () => '' },
    connectionService,
    openAIConfig: { apiKey: '' },
  });

  assert.equal(dependencies.connectionService, connectionService);
  assert.equal(typeof dependencies.businessContextLoader, 'function');
  assert.equal(typeof dependencies.keywordContextLoader, 'function');
  assert.equal(typeof dependencies.brandingLoader, 'function');
  assert.equal(dependencies.driveMediaService !== undefined, true);
  assert.equal(dependencies.imageGenerator.configured, false);
});
