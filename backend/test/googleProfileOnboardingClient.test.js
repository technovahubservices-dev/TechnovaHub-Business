import assert from 'node:assert/strict';
import test from 'node:test';
import { google } from 'googleapis';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';

test('onboarding client uses official matching, validation/create and verification endpoints', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async ({ url, params, data }) => ({ data: { name: 'locations/123', url, params, body: data } }));
  await googleBusinessProfileClient.searchGoogleLocations('token', { location: { title: 'Cafe' }, pageSize: 10 });
  await googleBusinessProfileClient.createLocation('token', 'accounts/a1', { title: 'Cafe' }, { validateOnly: true, requestId: 'request-1' });
  await googleBusinessProfileClient.voiceOfMerchantState('token', 'locations/123');
  await googleBusinessProfileClient.verificationOptions('token', 'locations/123', 'en');
  await googleBusinessProfileClient.verifyLocation('token', 'locations/123', { method: 'PHONE' });
  await googleBusinessProfileClient.verifications('token', 'locations/123');
  await googleBusinessProfileClient.completeVerification('token', 'locations/123/verifications/v1');
  const calls = request.mock.calls.map(({ arguments: [options] }) => options);
  assert.match(calls[0].url, /mybusinessbusinessinformation\.googleapis\.com\/v1alpha\/googleLocations:search$/);
  assert.equal(calls[0].data.location.title, 'Cafe');
  assert.equal(calls[1].url, 'https://mybusinessbusinessinformation.googleapis.com/v1/accounts/a1/locations');
  assert.equal(calls[1].params.validateOnly, true);
  assert.equal(calls[1].params.requestId, 'request-1');
  assert.equal(calls[2].url, 'https://mybusinessverifications.googleapis.com/v1/locations/123/VoiceOfMerchantState');
  assert.equal(calls[3].url, 'https://mybusinessverifications.googleapis.com/v1/locations/123:fetchVerificationOptions');
  assert.equal(calls[4].url, 'https://mybusinessverifications.googleapis.com/v1/locations/123:verify');
  assert.equal(calls[5].url, 'https://mybusinessverifications.googleapis.com/v1/locations/123/verifications');
  assert.equal(calls[6].url, 'https://mybusinessverifications.googleapis.com/v1/locations/123/verifications/v1:complete');
});
