import assert from 'node:assert/strict';
import test from 'node:test';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { resolveGooglePostScope } from '../services/googlePostScope.js';

const chain = (value) => ({ select: () => ({ lean: async () => value }) });

test('Google Post scope resolves a linked resource-name location after frontend ID normalization', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => chain({ _id: 'connection-1', workspace: 'workspace-1', user: 'user-1' }));
  t.mock.method(GoogleLocationLink, 'findOne', (filter) => {
    assert.equal(filter.accountResource, 'accounts/123');
    assert.equal(filter.locationResource, 'accounts/123/locations/456');
    assert.equal(filter.googleConnection, 'connection-1');
    return chain({ _id: 'link-1', workspace: 'workspace-1', googleConnection: 'connection-1' });
  });
  const result = await resolveGooglePostScope({ workspace: 'workspace-1', googleConnection: 'connection-1', accountId: '123', locationId: '456' });
  assert.equal(result.accountId, '123');
  assert.equal(result.locationId, '456');
});

test('Google Post scope remains unavailable for an unlinked normalized target', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => chain({ _id: 'connection-1', workspace: 'workspace-1' }));
  t.mock.method(GoogleLocationLink, 'findOne', () => chain(null));
  const result = await resolveGooglePostScope({ workspace: 'workspace-1', googleConnection: 'connection-1', accountId: '123', locationId: '999' });
  assert.equal(result, null);
});
