import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { reviewSyncParams } from '../src/services/googleReviewParams.js';

test('review sync normalizes Google resource names before sending the request', () => {
  const params = reviewSyncParams({
    business: { id: '6b08339d82323a1511891929' },
    account: { id: 'accounts/110438283449114146023' },
    location: { id: 'locations/931040112113679955' },
  }, '6b0833a98c5956193c652ded');

  assert.deepEqual(params, {
    businessId: '6b08339d82323a1511891929',
    accountId: '110438283449114146023',
    locationId: '931040112113679955',
    connectionId: '6b0833a98c5956193c652ded',
  });

  const dashboard = readFileSync(new URL('../src/components/GoogleReviewsDashboard.jsx', import.meta.url), 'utf8');
  assert.match(dashboard, /params:reviewSyncParams\(target,selectedConnectionId\)/);
  assert.doesNotMatch(dashboard, /accountId:target\.account\.id/);
  assert.doesNotMatch(dashboard, /locationId:target\.location\.id/);
});
