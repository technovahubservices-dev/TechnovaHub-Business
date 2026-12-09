import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMatchingDiagnosticRequests, createGoogleProfileOnboarding, summarizeDiagnosticRequest, validateBusinessInfo } from '../services/googleProfileOnboardingService.js';

const input = { businessName: 'Example Cafe', categoryId: 'categories/cafe', regionCode: 'IN', businessType: 'STOREFRONT', address: { regionCode: 'IN', addressLines: ['1 Main Street'] }, websiteUri: 'https://example.test' };

function fixtureModel() {
  const rows = [];
  return {
    rows,
    findOne: (filter) => ({ lean: async () => rows.find((row) => String(row.workspace) === String(filter.workspace) && row.requestId === filter.requestId) || null }),
    create: async (row) => { const value = { ...row, _id: `onboarding-${rows.length + 1}` }; rows.push(value); return value; },
    findOneAndUpdate: (filter, update) => ({ lean: async () => { const row = rows.find((item) => String(item._id) === String(filter._id)); Object.assign(row, update.$set); return row; } }),
  };
}

const connectionService = { withAccessToken: async (_user, operation) => ({ data: await operation('fixture-token') }) };

test('validates required business information and HTTPS websites', () => {
  assert.match(validateBusinessInfo({}).error, /required/);
  assert.match(validateBusinessInfo({ ...input, websiteUri: 'http://example.test' }).error, /HTTPS/);
  const payload = validateBusinessInfo(input).value;
  assert.equal(payload.categories.primaryCategory.name, 'categories/cafe');
  assert.equal(payload.primaryCategory, undefined);
  assert.equal(payload.languageCode, 'en');
});

test('builds valid storefront, service-area and hybrid Location category/address structures', () => {
  const storefront = validateBusinessInfo({ ...input, additionalCategoryIds: ['categories/bakery'], languageCode: 'en-IN' }).value;
  assert.deepEqual(storefront.categories, { primaryCategory: { name: 'categories/cafe' }, additionalCategories: [{ name: 'categories/bakery' }] });
  assert.ok(storefront.storefrontAddress);
  const serviceArea = validateBusinessInfo({ ...input, businessType: 'SERVICE_AREA', address: undefined, serviceArea: { places: { placeInfos: [{ placeId: 'ChIJtest' }] } } }).value;
  assert.equal(serviceArea.storefrontAddress, undefined); assert.deepEqual(serviceArea.serviceArea, { places: { placeInfos: [{ placeId: 'ChIJtest' }] } });
  const hybrid = validateBusinessInfo({ ...input, businessType: 'HYBRID', serviceArea: { places: { placeInfos: [{ placeId: 'ChIJtest' }] } } }).value;
  assert.ok(hybrid.storefrontAddress); assert.ok(hybrid.serviceArea);
});

test('builds query, minimal and field-isolated structured diagnostic requests with redacted summaries', () => {
  const built = buildMatchingDiagnosticRequests({ ...input, phone: '+911234567890', description: 'A private description' });
  assert.equal(built.error, undefined);
  assert.deepEqual(built.requests.map((item) => item.name), ['query-only', 'structured-minimal', 'structured-plus-categories', 'structured-plus-phoneNumbers', 'structured-plus-websiteUri', 'structured-plus-profile']);
  assert.equal(Object.keys(built.requests[0].request).includes('query'), true);
  assert.deepEqual(Object.keys(built.requests[1].request.location), ['title', 'languageCode', 'storefrontAddress']);
  assert.equal(built.requests.some((item) => item.request.location?.categories?.primaryCategory?.name === 'categories/cafe'), true);
  const summary = summarizeDiagnosticRequest(built.requests.find((item) => item.name === 'structured-plus-profile').request);
  assert.equal(summary.location.title.redacted, true); assert.equal(summary.location.title.length, input.businessName.length); assert.equal(summary.location.optionalFields.includes('profile'), true);
  assert.doesNotMatch(JSON.stringify(summary), /Example Cafe|private description/);
});

test('rejects display labels that are not Google category resource names', () => {
  const result = validateBusinessInfo({ ...input, categoryId: 'Cafe' });
  assert.match(result.error, /Google category resource/);
});

test('validates first, then creates exactly once with request idempotency', async () => {
  const model = fixtureModel(); const calls = []; const links = []; const profileClient = {
    searchGoogleLocations: async (_token, body) => { calls.push(['search', body]); return { googleLocations: [] }; },
    createLocation: async (_token, account, body, options) => { calls.push(['create', account, body, options]); return { name: 'locations/123', title: body.title }; },
  };
  const first = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, connectionService, profileClient, validateOnly: true, confirm: false, requestId: 'req-1' });
  assert.equal(first.status, 'VALIDATED'); assert.equal(calls[0][1].pageSize, 10); assert.equal(calls[0][1].accountResource, undefined); assert.equal(calls[1][3].validateOnly, true);
  assert.equal(calls[1][2].categories.primaryCategory.name, 'categories/cafe');
  assert.equal(calls[1][2].primaryCategory, undefined);
  assert.equal(calls[1][2].languageCode, 'en');
  assert.equal(calls[1][2].storefrontAddress.addressLines[0], '1 Main Street');
  const second = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, linkModel: { updateOne: async (filter, update, options) => links.push({ filter, update, options }) }, connectionService, profileClient, validateOnly: false, confirm: true, requestId: 'req-1' });
  assert.equal(second.status, 'CREATED'); assert.equal(calls.filter((call) => call[0] === 'create').length, 2);
  assert.deepEqual(calls[3][2].categories, calls[1][2].categories);
  assert.equal(calls[3][2].primaryCategory, undefined);
  assert.equal(links[0].filter.locationResource, 'locations/123'); assert.equal(links[0].options.upsert, true);
  const duplicate = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, connectionService, profileClient, validateOnly: false, confirm: true, requestId: 'req-1' });
  assert.equal(duplicate.locationResource, 'locations/123'); assert.equal(calls.filter((call) => call[0] === 'create').length, 2);
});

test('returns a match and never creates a duplicate', async () => {
  const model = fixtureModel(); let creates = 0; const result = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, connectionService, profileClient: { searchGoogleLocations: async () => ({ googleLocations: [{ location: { name: 'locations/existing' }, requestAdminRightsUri: 'https://business.google.com/request' }] }), createLocation: async () => { creates += 1; } }, validateOnly: true, requestId: 'req-match' });
  assert.equal(result.status, 'MATCH_FOUND'); assert.equal(result.matches.length, 1); assert.equal(creates, 0);
});

test('persists sanitized provider failures without exposing credentials', async () => {
  const model = fixtureModel(); const warnings = []; const error = Object.assign(new Error('request failed with bearer secret-token'), { response: { status: 403, data: { error: { status: 'PERMISSION_DENIED', message: 'Business API not enabled' } } } });
  const result = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, connectionService, profileClient: { searchGoogleLocations: async () => { throw error; } }, logger: { warn: (_message, data) => warnings.push(data) }, requestId: 'req-fail' });
  assert.equal(result.status, 'FAILED'); assert.equal(result.errorCode, 'PERMISSION_DENIED'); assert.equal(result.errorStage, 'matching'); assert.equal(warnings[0].stage, 'matching'); assert.match(warnings[0].endpoint, /v1\/googleLocations:search$/); assert.equal(warnings[0].googleMessage, 'Google access was denied.'); assert.doesNotMatch(JSON.stringify(warnings), /secret-token/);
});

test('captures only safe structured provider error details', async () => {
  const model = fixtureModel(); const warnings = [];
  const error = Object.assign(new Error('provider'), { response: { status: 400, data: { error: { status: 'INVALID_ARGUMENT', message: 'Invalid matching request', details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'location.serviceArea.businessType', description: 'invalid' }] }, { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'INVALID_ARGUMENT', domain: 'googleapis.com', metadata: { account: 'accounts/private', token: 'secret' } }] } } } });
  const result = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, connectionService, profileClient: { searchGoogleLocations: async () => { throw error; } }, logger: { warn: (_message, data) => warnings.push(data) }, requestId: 'req-details' });
  assert.equal(result.status, 'FAILED');
  assert.equal(result.diagnostics.googleCode, 'INVALID_ARGUMENT');
  assert.equal(result.diagnostics.httpStatus, 400);
  assert.deepEqual(result.diagnostics.googleDetails, [
    { type: 'type.googleapis.com/google.rpc.BadRequest', reason: undefined, domain: undefined, fieldPaths: ['location.serviceArea.businessType'], metadataKeys: undefined },
    { type: 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'INVALID_ARGUMENT', domain: 'googleapis.com', fieldPaths: undefined, metadataKeys: ['account', 'token'] },
  ]);
  assert.deepEqual(warnings[0].googleDetails, [
    { type: 'type.googleapis.com/google.rpc.BadRequest', reason: undefined, domain: undefined, fieldPaths: ['location.serviceArea.businessType'], metadataKeys: undefined },
    { type: 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'INVALID_ARGUMENT', domain: 'googleapis.com', fieldPaths: undefined, metadataKeys: ['account', 'token'] },
  ]);
  assert.doesNotMatch(JSON.stringify(warnings), /accounts\/private|secret/);
});

test('extracts nested provider details and cause diagnostics without exposing values', async () => {
  const model = fixtureModel(); const warnings = [];
  const error = Object.assign(new Error('wrapped provider failure'), { cause: Object.assign(new Error('inner bearer hidden-token'), { response: { status: 500, data: { error: { status: 'INTERNAL', message: 'Internal provider failure', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'BACKEND_ERROR', domain: 'googleapis.com' }] } } } }) });
  const result = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, connectionService, profileClient: { searchGoogleLocations: async () => { throw error; } }, logger: { warn: (_message, data) => warnings.push(data) }, requestId: 'req-cause' });
  assert.equal(result.diagnostics.httpStatus, 500);
  assert.equal(result.diagnostics.googleCode, 'INTERNAL');
  assert.equal(result.diagnostics.providerCause.name, 'Error');
  assert.equal(result.diagnostics.providerCause.name, 'Error');
  assert.equal(warnings[0].googleDetails[0].reason, 'BACKEND_ERROR');
  assert.doesNotMatch(JSON.stringify(warnings), /hidden-token/);
});

test('logs a sanitized matching request shape without business text or credentials', async () => {
  const model = fixtureModel(); const diagnostics = [];
  const result = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, connectionService, profileClient: { searchGoogleLocations: async () => ({ googleLocations: [{ location: { name: 'locations/existing' } }] }) }, logger: { info: (_message, data) => diagnostics.push(data) }, requestId: 'req-shape' });
  assert.equal(result.status, 'MATCH_FOUND');
  assert.deepEqual(diagnostics[0].request.locationKeys, ['categories', 'languageCode', 'storefrontAddress', 'title', 'websiteUri'].sort());
  assert.equal(diagnostics[0].request.titleLength, input.businessName.length);
  assert.equal(diagnostics[0].request.categoryResourceNames[0], 'categories/cafe');
  assert.doesNotMatch(JSON.stringify(diagnostics), /Example Cafe|1 Main Street|token/);
});

test('forwards sanitized attempt diagnostics with the onboarding correlation ID', async () => {
  const model = fixtureModel(); const events = [];
  const logger = { info: (message, data) => events.push({ level: 'info', message, data }), warn: (message, data) => events.push({ level: 'warn', message, data }) };
  const result = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, connectionService, profileClient: { searchGoogleLocations: async (_token, _request, options) => { options.onAttempt({ attempt: 1, maxAttempts: 3, httpStatus: 500, googleCode: 'INTERNAL', elapsedMs: 12, retryDecision: 'retry' }); options.onRetry({ attempt: 1, nextAttempt: 2, maxAttempts: 3, httpStatus: 500, googleCode: 'INTERNAL', delayMs: 100 }); options.onAttempt({ attempt: 2, maxAttempts: 3, httpStatus: 200, googleCode: null, elapsedMs: 8, retryDecision: 'success' }); return { googleLocations: [{ location: { name: 'locations/existing' } }] }; } }, logger, requestId: 'req-attempts' });
  assert.equal(result.status, 'MATCH_FOUND');
  assert.deepEqual(events.filter((event) => event.message !== 'Google profile matching request').map((event) => event.message), ['Google profile matching attempt', 'Google profile matching retry scheduled', 'Google profile matching attempt']);
  assert.deepEqual(events.filter((event) => event.message !== 'Google profile matching request').map((event) => event.level), ['warn', 'warn', 'info']);
  assert.ok(events.every((event) => event.data.requestId === 'req-attempts'));
  assert.doesNotMatch(JSON.stringify(events), /Example Cafe|1 Main Street|https:\/\/example\.test|token/);
});

test('preserves matching provider status and code for common Google failures', async () => {
  for (const [status, code] of [[400, 'INVALID_ARGUMENT'], [401, 'UNAUTHENTICATED'], [403, 'PERMISSION_DENIED'], [429, 'RESOURCE_EXHAUSTED'], [500, 'INTERNAL']]) {
    const model = fixtureModel();
    const result = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, connectionService, profileClient: { searchGoogleLocations: async () => { throw Object.assign(new Error('upstream failure'), { response: { status, data: { error: { status: code, message: `failure ${status}` } } } }); } }, requestId: `req-${status}` });
    assert.equal(result.status, 'FAILED'); assert.equal(result.errorCode, code); assert.equal(result.errorStage, 'matching'); assert.match(result.errorMessage, /Google /);
  }
});

test('preserves the provider internal error message and matching stage for the production failure shape', async () => {
  const model = fixtureModel();
  const result = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, connectionService, profileClient: { searchGoogleLocations: async () => { throw Object.assign(new Error('Request failed'), { response: { status: 500, data: { error: { status: 'INTERNAL', message: 'Internal error encountered.' } } } }); } }, requestId: 'req-production-shape' });
  assert.equal(result.status, 'FAILED'); assert.equal(result.errorCode, 'INTERNAL'); assert.equal(result.errorStage, 'matching'); assert.equal(result.errorMessage, 'Google returned a temporary internal error.');
});

test('records OAuth reauthorization failures without attempting a match', async () => {
  const model = fixtureModel(); let called = false;
  const result = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'accounts/a1', model, connectionService: { withAccessToken: async () => ({ connectionStatus: 'reauthorization_required' }) }, profileClient: { searchGoogleLocations: async () => { called = true; } }, requestId: 'req-oauth' });
  assert.equal(result.status, 'FAILED'); assert.equal(result.errorCode, 'reauthorization_required'); assert.equal(result.errorStage, 'matching'); assert.equal(called, false);
});

test('rejects malformed Google account resources before contacting the provider', async () => {
  const model = fixtureModel(); let called = false;
  const result = await createGoogleProfileOnboarding({ input, workspaceId: 'w1', userId: 'u1', connectionId: 'c1', accountResource: 'locations/not-an-account', model, connectionService, profileClient: { searchGoogleLocations: async () => { called = true; } } });
  assert.equal(result.status, 'INVALID'); assert.equal(result.errorCode, 'invalid_account'); assert.equal(called, false);
});

