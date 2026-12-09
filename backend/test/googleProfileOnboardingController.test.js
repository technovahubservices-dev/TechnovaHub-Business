import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoogleProfileOnboardingController } from '../controllers/googleProfileOnboardingController.js';

const req = (role = 'business_owner', body = {}) => ({ user: { _id: 'user-1' }, workspace: { workspace: { _id: 'workspace-1' }, role }, body, query: {}, params: {} });
const res = () => ({ statusCode: 200, payload: null, status(code) { this.statusCode = code; return this; }, json(value) { this.payload = value; return this; } });

test('creation is owner/admin protected and returns a safe authorization error', async () => {
  const controller = createGoogleProfileOnboardingController({ connectionService: {}, profileClient: {} });
  const response = res(); await controller.create(req('staff', { confirm: true }), response);
  assert.equal(response.statusCode, 403); assert.match(response.payload.error, /Owner or administrator/);
});

test('workspace-scoped onboarding lookup cannot return another workspace record', async () => {
  const model = { findOne: (filter) => ({ lean: async () => filter.workspace === 'workspace-1' ? { _id: filter._id, workspace: filter.workspace } : null }) };
  const controller = createGoogleProfileOnboardingController({ model, connectionService: {}, profileClient: {} });
  const request = req(); request.params.id = 'onboarding-1'; const response = res(); await controller.get(request, response);
  assert.equal(response.statusCode, 200); assert.equal(response.payload.onboarding.workspace, 'workspace-1');
});

test('linked location endpoint serializes only workspace-scoped links', async () => {
  const original = (await import('../models/GoogleLocationLink.js')).default;
  const oldFind = original.find;
  original.find = () => ({ select: () => ({ lean: async () => [{ locationResource: 'locations/1' }] }) });
  try {
    const controller = createGoogleProfileOnboardingController({ connectionService: {}, profileClient: {} }); const response = res(); await controller.links(req(), response);
    assert.deepEqual(response.payload.locations, [{ locationResource: 'locations/1' }]);
  } finally { original.find = oldFind; }
});

test('provider matching failures return the sanitized actionable error contract', async () => {
  const rows = [];
  const model = {
    findOne: () => ({ lean: async () => null }),
    create: async (value) => { const row = { ...value, _id: 'onboarding-1' }; rows.push(row); return row; },
    findOneAndUpdate: (_filter, update) => ({ lean: async () => ({ ...rows[0], ...update.$set }) }),
  };
  let creates = 0; const connectionService = { withAccessToken: async () => ({ providerError: Object.assign(new Error('provider'), { cause: Object.assign(new Error('sensitive bearer hidden-token'), { response: { status: 403, data: { error: { status: 'PERMISSION_DENIED', message: 'Business API access is not enabled.', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_DENIED', metadata: { account: 'private-account' } }] } } } }) }) }) };
  const controller = createGoogleProfileOnboardingController({ model, connectionService, profileClient: { createLocation: async () => { creates += 1; } } });
  const request = req('business_owner', { connectionId: 'connection-1', accountResource: 'accounts/a1', confirm: false, validateOnly: true, businessName: 'Cafe', categoryId: 'categories/cafe', regionCode: 'IN', businessType: 'SERVICE_AREA' });
  const response = res(); await controller.create(request, response);
  assert.equal(response.statusCode, 502); assert.equal(response.payload.code, 'PERMISSION_DENIED'); assert.equal(response.payload.stage, 'matching'); assert.equal(response.payload.error, 'Google access was denied.'); assert.match(response.payload.requestId, /^[0-9a-f-]{36}$/); assert.deepEqual(response.payload.onboarding.diagnostics.googleDetails[0].metadataKeys, ['account']); assert.equal(response.payload.onboarding.diagnostics.providerCause.name, 'Error'); assert.doesNotMatch(JSON.stringify(response.payload), /hidden-token|private-account|Business API access/); assert.equal(creates, 0);
});

test('admin diagnostic compares query, minimal and optional structured requests without creating', async () => {
  const calls = [];
  const controller = createGoogleProfileOnboardingController({ connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('fixture-token') }) }, profileClient: { searchGoogleLocationsDiagnostic: async (_token, body) => { calls.push(body); return { ok: true, status: 200, headers: { 'x-goog-request-id': 'trace-1' }, data: { googleLocations: [] }, durationMs: 3 }; } } });
  const request = req('administrator', { connectionId: 'connection-1', businessName: 'Cafe', categoryId: 'categories/cafe', regionCode: 'IN', businessType: 'STOREFRONT', address: { regionCode: 'IN', addressLines: ['1 Main Street'] }, websiteUri: 'https://example.test' });
  const response = res(); await controller.matchingDiagnostic(request, response);
  assert.equal(response.statusCode, 200); assert.equal(response.payload.results.length, 4); assert.equal(calls.length, 4);
  assert.deepEqual(Object.keys(calls[0]), ['pageSize', 'query']); assert.deepEqual(Object.keys(calls[1].location), ['title', 'languageCode', 'storefrontAddress']); assert.equal(response.payload.results[0].responseHeaders['x-goog-request-id'], 'trace-1');
});

test('diagnostic is owner/admin-only and never invokes profile creation', async () => {
  let called = false;
  const controller = createGoogleProfileOnboardingController({ connectionService: {}, profileClient: { searchGoogleLocationsDiagnostic: async () => { called = true; } } });
  const response = res(); await controller.matchingDiagnostic(req('staff', { connectionId: 'connection-1' }), response);
  assert.equal(response.statusCode, 403); assert.equal(called, false);
});
