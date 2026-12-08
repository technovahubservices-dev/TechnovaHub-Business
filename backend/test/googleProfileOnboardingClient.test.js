import assert from 'node:assert/strict';
import test from 'node:test';
import { google } from 'googleapis';
import { googleBusinessProfileClient, withTransientRetries } from '../services/googleBusinessProfileClient.js';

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
  let calls = 0; const delays = [];
  const result = await withTransientRetries(async () => { calls += 1; if (calls < 3) throw Object.assign(new Error('temporary provider failure'), { response: { status: 500 } }); return { googleLocations: [] }; }, { sleep: async (delay) => delays.push(delay) });
  assert.deepEqual(result, { googleLocations: [] }); assert.equal(calls, 3); assert.deepEqual(delays, [100, 200]);
});

test('matching stops after bounded transient retries and preserves persistent 5xx failure', async () => {
  let calls = 0;
  await assert.rejects(() => withTransientRetries(async () => { calls += 1; throw Object.assign(new Error('internal'), { response: { status: 500 } }); }, { sleep: async () => {} }), /internal/);
  assert.equal(calls, 3);
});

test('matching does not retry non-transient provider failures', async () => {
  let calls = 0;
  await assert.rejects(() => withTransientRetries(async () => { calls += 1; throw Object.assign(new Error('forbidden'), { response: { status: 403 } }); }, { sleep: async () => {} }), /forbidden/);
  assert.equal(calls, 1);
});
