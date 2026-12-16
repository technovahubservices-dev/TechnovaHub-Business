import assert from 'node:assert/strict';
import test from 'node:test';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import ScheduledAction from '../models/ScheduledAction.js';
import { rescheduleGooglePostOperation } from '../services/googlePostReschedulingService.js';

const operation = { _id: 'operation-1', workspace: 'workspace-1', operationType: 'CREATE', version: 1, status: 'QUEUED', scheduledAt: new Date('2027-01-01T00:00:00Z'), queueJobId: 'old-job' };

test('rescheduling refuses a missing ScheduledAction before changing the operation', async (t) => {
  t.mock.method(GooglePostPublicationOperation, 'findOne', () => ({ lean: async () => operation }));
  t.mock.method(ScheduledAction, 'findOne', () => ({ lean: async () => null }));
  let updates = 0;
  t.mock.method(GooglePostPublicationOperation, 'findOneAndUpdate', async () => { updates += 1; return { lean: async () => operation }; });
  const result = await rescheduleGooglePostOperation({ operationId: operation._id, workspaceId: operation.workspace, scheduledAt: '2027-01-02T00:00:00Z', timezone: 'UTC' });
  assert.deepEqual(result, { status: 'BLOCKED', reasonCode: 'scheduled_action_missing' });
  assert.equal(updates, 0);
});

test('rescheduling updates the operation/action version and replaces the delayed job', async (t) => {
  t.mock.method(GooglePostPublicationOperation, 'findOne', () => ({ lean: async () => operation }));
  const action = { _id: 'action-1', resourceId: operation._id, workspace: operation.workspace, actionType: 'GOOGLE_POST_PUBLICATION', operationVersion: 1, status: 'QUEUED', queueJobId: 'old-job' };
  t.mock.method(ScheduledAction, 'findOne', () => ({ lean: async () => action }));
  t.mock.method(GooglePostPublicationOperation, 'findOneAndUpdate', () => ({ lean: async () => ({ ...operation, version: 2, status: 'SCHEDULED' }) }));
  t.mock.method(ScheduledAction, 'findOneAndUpdate', () => ({ lean: async () => ({ ...action, operationVersion: 2, status: 'SCHEDULED' }) }));
  t.mock.method(ScheduledAction, 'updateOne', async () => ({ matchedCount: 1 }));
  t.mock.method(GooglePostPublicationOperation, 'updateOne', async () => ({ matchedCount: 1 }));
  const removed = [];
  const result = await rescheduleGooglePostOperation({ operationId: operation._id, workspaceId: operation.workspace, scheduledAt: '2027-01-02T00:00:00Z', timezone: 'UTC', queue: { getJob: async () => ({ remove: async () => removed.push('old') }) }, enqueue: async () => ({ id: 'new-job' }) });
  assert.equal(result.status, 'RESCHEDULED');
  assert.equal(result.version, 2);
  assert.deepEqual(removed, ['old']);
});
