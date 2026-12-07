import assert from 'node:assert/strict';
import test from 'node:test';
import { syncServiceToGoogleLocation } from '../services/googleServiceCatalogSyncService.js';

const service = { kind: 'SERVICE', name: 'Google Business Profile Optimization', category: 'marketing', description: 'Profile support' };
const link = { workspace: 'workspace-1', googleConnection: 'connection-1', locationResource: 'accounts/account-1/locations/location-1', status: 'linked' };
const connectionService = { withAccessToken: async (_user, operation) => ({ data: await operation('access-token') }) };

test('sync preserves existing services, writes once, and verifies the saved list', async () => {
  const calls = [];
  const lists = [
    { metadata: { canModifyServiceList: true }, categories: { primaryCategory: { name: 'categories/gcid:software_company' } }, serviceItems: [{ freeFormServiceItem: { label: { displayName: 'Existing service' } } }] },
    { metadata: { canModifyServiceList: true }, categories: { primaryCategory: { name: 'categories/gcid:software_company' } }, serviceItems: [{ freeFormServiceItem: { label: { displayName: 'Existing service' } } }, { freeFormServiceItem: { category: 'gcid:software_company', label: { displayName: service.name } } }] },
  ];
  const result = await syncServiceToGoogleLocation({ service, locationId: 'location-1', userId: 'user-1', workspaceId: 'workspace-1', link, connectionService, profileClient: { serviceItems: async () => lists.shift(), updateServiceItems: async (_token, _id, items) => { calls.push(items); } } });
  assert.equal(result.status, 'SYNCED');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 2);
  assert.equal(calls[0][0].freeFormServiceItem.label.displayName, 'Existing service');
  assert.equal(calls[0][1].freeFormServiceItem.category, 'gcid:software_company');
  assert.equal(calls[0][1].isOffered, undefined);
  assert.equal(calls[0][1].freeFormServiceItem.categoryId, undefined);
});

test('duplicate service is not written but is confirmed by a second read', async () => {
  let reads = 0; let writes = 0;
  const result = await syncServiceToGoogleLocation({ service, locationId: 'location-1', userId: 'user-1', workspaceId: 'workspace-1', link, connectionService, profileClient: { serviceItems: async () => { reads += 1; return { metadata: { canModifyServiceList: true }, categories: { primaryCategory: { name: 'categories/gcid:software_company' } }, serviceItems: [{ freeFormServiceItem: { label: { displayName: service.name } } }] }; }, updateServiceItems: async () => { writes += 1; } } });
  assert.equal(result.status, 'SYNCED');
  assert.equal(result.alreadyPresent, true);
  assert.equal(reads, 2);
  assert.equal(writes, 0);
});

test('ineligible location never writes', async () => {
  let writes = 0;
  const result = await syncServiceToGoogleLocation({ service, locationId: 'location-1', userId: 'user-1', workspaceId: 'workspace-1', link, connectionService, profileClient: { serviceItems: async () => ({ metadata: { canModifyServiceList: false }, categories: { primaryCategory: { name: 'categories/gcid:software_company' } }, serviceItems: [] }), updateServiceItems: async () => { writes += 1; } } });
  assert.equal(result.status, 'NOT_ELIGIBLE');
  assert.equal(writes, 0);
});

test('cross-workspace location links fail closed before any Google call', async () => {
  let reads = 0;
  await assert.rejects(() => syncServiceToGoogleLocation({ service, locationId: 'location-1', userId: 'user-1', workspaceId: 'workspace-1', link: { ...link, workspace: 'workspace-2' }, connectionService, profileClient: { serviceItems: async () => { reads += 1; return {}; } } }), { code: 'workspace_mismatch' });
  assert.equal(reads, 0);
});

test('two locations report independently when one provider write fails', async () => {
  const results = await Promise.all([
    syncServiceToGoogleLocation({ service, locationId: 'location-1', userId: 'user-1', workspaceId: 'workspace-1', link, connectionService, profileClient: { serviceItems: async () => ({ metadata: { canModifyServiceList: true }, categories: { primaryCategory: { name: 'categories/gcid:software_company' } }, serviceItems: [{ freeFormServiceItem: { label: { displayName: service.name } } }] }) } }),
    syncServiceToGoogleLocation({ service, locationId: 'location-2', userId: 'user-1', workspaceId: 'workspace-1', link: { ...link, locationResource: 'accounts/account-1/locations/location-2' }, connectionService, profileClient: { serviceItems: async () => { throw Object.assign(new Error('rate limited'), { response: { status: 429, data: { error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } } } }); }, updateServiceItems: async () => {} } }),
  ]);
  assert.equal(results[0].status, 'SYNCED');
  assert.equal(results[1].status, 'FAILED');
  assert.match(results[1].error, /429 RESOURCE_EXHAUSTED/);
});

test('invalid internal category is never sent as a Google category ID', async () => {
  let writes = 0;
  const result = await syncServiceToGoogleLocation({ service, locationId: 'location-1', userId: 'user-1', workspaceId: 'workspace-1', link, connectionService, profileClient: { serviceItems: async () => ({ metadata: { canModifyServiceList: true }, categories: { primaryCategory: { displayName: 'Software company' } }, serviceItems: [] }), updateServiceItems: async () => { writes += 1; } } });
  assert.equal(result.status, 'FAILED');
  assert.equal(result.error, 'Google primary category could not be resolved to a valid category ID for this location.');
  assert.equal(writes, 0);
});

test('provider validation errors are surfaced and sanitized', async () => {
  const error = Object.assign(new Error('request failed'), { response: { status: 400, data: { error: { status: 'INVALID_ARGUMENT', message: 'Unknown name "isOffered" at location.service_items[0]; Unknown name "categoryId" at location.service_items[0].free_form_service_item' } } } });
  const result = await syncServiceToGoogleLocation({ service, locationId: 'location-1', userId: 'user-1', workspaceId: 'workspace-1', link, connectionService, logger: { warn() {} }, profileClient: { serviceItems: async () => ({ metadata: { canModifyServiceList: true }, categories: { primaryCategory: { name: 'categories/gcid:software_company' } }, serviceItems: [] }), updateServiceItems: async () => { throw error; } } });
  assert.equal(result.status, 'FAILED');
  assert.match(result.error, /400 INVALID_ARGUMENT/);
  assert.match(result.error, /Unknown name.*isOffered/);
  assert.match(result.error, /categoryId/);
  assert.doesNotMatch(result.error, /access_token|refresh_token/);
});

test('v1 payload removes unsupported legacy fields from preserved services', async () => {
  let payload;
  let reads = 0;
  const result = await syncServiceToGoogleLocation({ service, locationId: 'location-1', userId: 'user-1', workspaceId: 'workspace-1', link, connectionService, profileClient: { serviceItems: async () => { reads += 1; return reads === 1 ? { metadata: { canModifyServiceList: true }, categories: { primaryCategory: { name: 'categories/gcid:software_company' } }, serviceItems: [{ isOffered: true, freeFormServiceItem: { categoryId: 'gcid:software_company', label: { displayName: 'Existing' } } }] } : { metadata: { canModifyServiceList: true }, serviceItems: [{ freeFormServiceItem: { category: 'gcid:software_company', label: { displayName: service.name } } }] }; }, updateServiceItems: async (_token, _id, items) => { payload = items; } } });
  assert.equal(result.status, 'SYNCED');
  assert.deepEqual(payload, [
    { freeFormServiceItem: { category: 'gcid:software_company', label: { displayName: 'Existing' } } },
    { freeFormServiceItem: { category: 'gcid:software_company', label: { displayName: service.name, description: service.description } } },
  ]);
});
