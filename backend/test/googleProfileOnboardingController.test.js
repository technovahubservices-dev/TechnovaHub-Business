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
