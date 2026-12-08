import assert from 'node:assert/strict';
import test from 'node:test';
import { google } from 'googleapis';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';

test('attributes client uses official v1 metadata, get, update and Google-updated methods', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async ({ params, data, url }) => ({ data: { attributeMetadata: [], attributes: [], params, body: data, url } }));
  await googleBusinessProfileClient.attributeMetadata('token', 'locations/123');
  await googleBusinessProfileClient.getAttributes('token', '123');
  await googleBusinessProfileClient.updateAttributes('token', '123', [{ name: 'attributes/wifi', values: [true] }], ['attributes/wifi']);
  await googleBusinessProfileClient.googleUpdatedAttributes('token', '123');
  const calls = request.mock.calls.map(({ arguments: [options] }) => options);
  assert.equal(calls[0].params.parent, 'locations/123');
  assert.equal(calls[0].params.pageSize, 200);
  assert.equal(calls[1].url, 'https://mybusinessbusinessinformation.googleapis.com/v1/locations/123/attributes');
  assert.equal(calls[2].params.attributeMask, 'attributes/wifi');
  assert.deepEqual(calls[2].data, { name: 'locations/123/attributes', attributes: [{ name: 'attributes/wifi', values: [true] }] });
  assert.equal(calls[3].url, 'https://mybusinessbusinessinformation.googleapis.com/v1/locations/123/attributes:getGoogleUpdated');
});
