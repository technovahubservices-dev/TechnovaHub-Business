import assert from 'node:assert/strict';
import test from 'node:test';
import { google } from 'googleapis';
import { googleBusinessProfileClient, normalizeProviderError, withTransientRetries } from '../services/googleBusinessProfileClient.js';

test('onboarding client uses official matching, validation/create and verification endpoints', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async ({ url, params, data }) => ({ data: { name: 'locations/123', url, params, body: data } }));
  await googleBusinessProfileClient.searchGoogleLocations('token', { location: { title: 'Cafe' }, pageSize: 10 });
  await googleBusinessProfileClient.createLocation('token', 'accounts/a1', {
    title: 'Cafe',
    languageCode: 'en',
    categories: { primaryCategory: { name: 'categories/cafe' } },
    storefrontAddress: { regionCode: 'IN', addressLines: ['1 Main Street'] },
  }, { validateOnly: true, requestId: 'request-1' });
  await googleBusinessProfileClient.voiceOfMerchantState('token', 'locations/123');
  await googleBusinessProfileClient.verificationOptions('token', 'locations/123', 'en');
  await googleBusinessProfileClient.verifyLocation('token', 'locations/123', { method: 'PHONE' });
  await googleBusinessProfileClient.verifications('token', 'locations/123');
  await googleBusinessProfileClient.completeVerification('token', 'locations/123/verifications/v1');
  const calls = request.mock.calls.map(({ arguments: [options] }) => options);
  assert.match(calls[0].url, /mybusinessbusinessinformation\.googleapis\.com\/v1\/googleLocations:search$/);
  assert.equal(calls[0].data.location.title, 'Cafe');
  assert.equal(calls[0].data.accountResource, undefined);
  assert.equal(calls[1].url, 'https://mybusinessbusinessinformation.googleapis.com/v1/accounts/a1/locations');
  assert.equal(calls[1].params.validateOnly, true);
  assert.equal(calls[1].params.requestId, 'request-1');
  assert.equal(calls[1].data.categories.primaryCategory.name, 'categories/cafe');
  assert.equal(calls[1].data.primaryCategory, undefined);
  assert.equal(calls[1].data.languageCode, 'en');
  assert.equal(calls[2].url, 'https://mybusinessverifications.googleapis.com/v1/locations/123/VoiceOfMerchantState');
  assert.equal(calls[3].url, 'https://mybusinessverifications.googleapis.com/v1/locations/123:fetchVerificationOptions');
  assert.equal(calls[4].url, 'https://mybusinessverifications.googleapis.com/v1/locations/123:verify');
  assert.equal(calls[5].url, 'https://mybusinessverifications.googleapis.com/v1/locations/123/verifications');
  assert.equal(calls[6].url, 'https://mybusinessverifications.googleapis.com/v1/locations/123/verifications/v1:complete');
});

test('diagnostic matching comparison supports structured location and text query without fallback', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async ({ data }) => ({ data: { googleLocations: [], received: data } }));
  const structured = await googleBusinessProfileClient.searchGoogleLocations('token', {
    pageSize: 10,
    location: { title: 'Cafe', languageCode: 'en', categories: { primaryCategory: { name: 'categories/cafe' } }, storefrontAddress: { regionCode: 'IN', addressLines: ['1 Main Street'] } },
  });
  const query = await googleBusinessProfileClient.searchGoogleLocations('token', { pageSize: 10, query: 'Cafe, India' });
  assert.deepEqual(request.mock.calls[0].arguments[0].data, { pageSize: 10, location: { title: 'Cafe', languageCode: 'en', categories: { primaryCategory: { name: 'categories/cafe' } }, storefrontAddress: { regionCode: 'IN', addressLines: ['1 Main Street'] } } });
  assert.deepEqual(request.mock.calls[1].arguments[0].data, { pageSize: 10, query: 'Cafe, India' });
  assert.deepEqual(structured.googleLocations, []); assert.deepEqual(query.googleLocations, []);
});

test('read-only diagnostic search captures safe response headers and provider details without retries', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async () => { throw Object.assign(new Error('private provider message'), { response: { status: 500, config: { data: {} }, headers: { 'x-goog-request-id': 'trace-123', authorization: 'Bearer secret' }, data: { error: { status: 'INTERNAL', message: 'private provider message', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'BACKEND_ERROR', metadata: { account: 'private' } }] } } } }); });
  const result = await googleBusinessProfileClient.searchGoogleLocationsDiagnostic('token', { pageSize: 10, query: 'redacted' });
  assert.equal(request.mock.calls.length, 1);
  assert.equal(result.ok, false); assert.equal(result.status, 500); assert.equal(result.headers['x-goog-request-id'], 'trace-123'); assert.equal(result.headers.authorization, undefined);
  assert.equal(result.error.code, 'INTERNAL'); assert.equal(result.error.details[0].reason, 'BACKEND_ERROR'); assert.doesNotMatch(JSON.stringify(result), /private provider message|private|secret/);
});

test('category discovery follows every page, preserves region parameters, and removes duplicate IDs', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async ({ params }) => ({ data: params.pageToken ? { categories: [{ name: 'categories/Bakery', displayName: 'Bakery' }, { name: 'categories/Auto', displayName: 'Auto duplicate' }] } : { categories: [{ name: 'categories/Auto', displayName: 'Auto' }, { name: 'categories/Beauty', displayName: 'Beauty' }], nextPageToken: 'page-2' } }));
  const data = await googleBusinessProfileClient.categories('token', { regionCode: 'IN', languageCode: 'en' });
  assert.deepEqual(data.categories.map((item) => item.name), ['categories/Auto', 'categories/Beauty', 'categories/Bakery']);
  assert.equal(request.mock.calls.length, 2);
  assert.equal(request.mock.calls[0].arguments[0].params.regionCode, 'IN');
  assert.equal(request.mock.calls[1].arguments[0].params.pageToken, 'page-2');
});

test('category discovery preserves provider errors', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  t.mock.method(transport, 'request', async () => { throw Object.assign(new Error('quota'), { response: { status: 429 } }); });
  await assert.rejects(() => googleBusinessProfileClient.categories('token', { regionCode: 'IN' }));
});

test('matching retries transient Google 5xx responses and succeeds within the bound', async () => {
  let calls = 0; const delays = []; const attempts = []; const retries = []; const failures = [];
  const result = await withTransientRetries(async () => { calls += 1; if (calls < 3) throw Object.assign(new Error('temporary provider failure'), { response: { status: 500, data: { error: { status: 'INTERNAL' } } } }); return { googleLocations: [] }; }, { sleep: async (delay) => delays.push(delay), onAttempt: (details) => attempts.push(details), onRetry: (details) => retries.push(details), onFinalFailure: (details) => failures.push(details) });
  assert.deepEqual(result, { googleLocations: [] }); assert.equal(calls, 3); assert.deepEqual(delays, [100, 200]); assert.deepEqual(attempts.map((item) => [item.attempt, item.maxAttempts, item.httpStatus, item.retryDecision]), [[1, 3, 500, 'retry'], [2, 3, 500, 'retry'], [3, 3, 200, 'success']]); assert.deepEqual(retries.map((item) => item.delayMs), [100, 200]); assert.equal(failures.length, 0);
});

test('matching retries a nested Gaxios cause and stops at three total attempts', async () => {
  let calls = 0; const attempts = [];
  await assert.rejects(() => withTransientRetries(async () => {
    calls += 1;
    const cause = Object.assign(new Error('nested provider failure with secret-token'), { response: { status: 502, data: { error: { status: 'BAD_GATEWAY', message: 'sensitive provider text' } } } });
    throw Object.assign(new Error('wrapped failure'), { cause });
  }, { sleep: async () => {}, onAttempt: (details) => attempts.push(details) }));
  assert.equal(calls, 3);
  assert.deepEqual(attempts.map((item) => [item.httpStatus, item.googleCode, item.retryDecision]), [[502, 'BAD_GATEWAY', 'retry'], [502, 'BAD_GATEWAY', 'retry'], [502, 'BAD_GATEWAY', 'final_failure']]);
  assert.equal(attempts[2].googleMessage, 'Google returned a temporary internal error.');
  assert.deepEqual(attempts[2].providerCause, { name: 'Error' });
  assert.doesNotMatch(JSON.stringify(attempts), /secret-token|sensitive provider text/);
});

test('provider diagnostics bound cyclic cause chains and retain only safe fields', () => {
  const first = new Error('sensitive outer message'); const second = new Error('sensitive nested message');
  first.cause = second; second.cause = first;
  second.response = { status: 500, data: { error: { status: 'INTERNAL', message: 'private provider message', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'BACKEND_ERROR', metadata: { secret: 'hidden' } }] } } };
  const diagnostics = normalizeProviderError(first);
  assert.equal(diagnostics.status, 500);
  assert.equal(diagnostics.message, 'Google returned a temporary internal error.');
  assert.deepEqual(diagnostics.details, [{ type: 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'BACKEND_ERROR', domain: undefined, fieldPaths: undefined, metadataKeys: ['secret'] }]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /sensitive|private provider message|hidden/);
});

test('matching stops after bounded transient retries and preserves persistent 5xx failure', async () => {
  let calls = 0; const attempts = []; const failures = [];
  await assert.rejects(() => withTransientRetries(async () => { calls += 1; throw Object.assign(new Error('internal'), { response: { status: 500, data: { error: { status: 'INTERNAL' } } } }); }, { sleep: async () => {}, onAttempt: (details) => attempts.push(details), onFinalFailure: (details) => failures.push(details) }), /internal/);
  assert.equal(calls, 3); assert.deepEqual(attempts.map((item) => item.retryDecision), ['retry', 'retry', 'final_failure']); assert.deepEqual(failures.map((item) => [item.attempt, item.maxAttempts, item.httpStatus, item.googleCode]), [[3, 3, 500, 'INTERNAL']]);
});

test('matching does not retry non-transient provider failures', async () => {
  let calls = 0; const attempts = []; const retries = []; const failures = [];
  await assert.rejects(() => withTransientRetries(async () => { calls += 1; throw Object.assign(new Error('forbidden'), { response: { status: 403, data: { error: { status: 'PERMISSION_DENIED' } } } }); }, { sleep: async () => {}, onAttempt: (details) => attempts.push(details), onRetry: (details) => retries.push(details), onFinalFailure: (details) => failures.push(details) }), /forbidden/);
  assert.equal(calls, 1); assert.deepEqual(attempts.map((item) => [item.httpStatus, item.googleCode, item.retryDecision]), [[403, 'PERMISSION_DENIED', 'no_retry']]); assert.equal(retries.length, 0); assert.deepEqual(failures.map((item) => [item.httpStatus, item.googleCode]), [[403, 'PERMISSION_DENIED']]);
});
