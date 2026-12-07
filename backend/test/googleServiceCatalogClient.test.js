import assert from 'node:assert/strict';
import test from 'node:test';
import { google } from 'googleapis';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';

test('Business Information service sync uses serviceItems metadata read and patch masks', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async ({ params, data }) => ({ data: { ...((typeof data === 'string' && data) ? JSON.parse(data) : data || {}), metadata: { canModifyServiceList: true }, serviceItems: [] }, params }));
  await googleBusinessProfileClient.serviceItems('access', 'locations/123');
  await googleBusinessProfileClient.updateServiceItems('access', '123', [{ freeFormServiceItem: { categoryId: 'other', label: { displayName: 'Consulting' } } }]);
  const [read, update] = request.mock.calls.map(({ arguments: [options] }) => options);
  assert.equal(read.params.readMask, 'serviceItems,metadata,categories');
  assert.equal(update.params.updateMask, 'serviceItems');
  assert.deepEqual(update.data.serviceItems[0].freeFormServiceItem.label, { displayName: 'Consulting' });
});
