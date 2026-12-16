import test from 'node:test';
import assert from 'node:assert/strict';
import ChecklistItem from '../models/ChecklistItem.js';
import { backfillChecklistItems, DEFAULT_CHECKLIST_ITEMS, ensureChecklistItems, hasConnectedGoogleLocation, previewChecklistBackfill } from '../services/checklistService.js';

function chain(value) {
  return { select: () => chain(value), sort: () => chain(value), lean: async () => value };
}

function store(initial = []) {
  const records = initial.map((item) => ({ ...item }));
  return {
    records,
    bulkWrite: async (operations) => {
      for (const { updateOne } of operations) {
        const existing = records.find((item) => String(item.workspace) === String(updateOne.filter.workspace) && item.key === updateOne.filter.key);
        if (existing) {
          Object.assign(existing, updateOne.update.$set);
        } else if (updateOne.upsert) {
          records.push({ ...updateOne.update.$setOnInsert, ...updateOne.update.$set, ...updateOne.filter, _id: `${updateOne.filter.workspace}:${updateOne.filter.key}` });
        }
      }
    },
    find: (filter) => chain(records.filter((item) => String(item.workspace) === String(filter.workspace))),
  };
}

function googleModels({ connected = false } = {}) {
  return {
    linkModel: { find: (filter) => { assert.deepEqual(filter, { workspace: filter.workspace, status: 'linked' }); return chain(connected ? [{ googleConnection: 'connection-1', accountResource: 'accounts/account-1', locationResource: 'accounts/account-1/locations/location-1' }] : []); } },
    connectionModel: { find: (filter) => { assert.deepEqual(filter._id, { $in: ['connection-1'] }); return chain(connected ? [{ _id: 'connection-1', workspace: filter.workspace, credentials: { access: 'access', refresh: 'refresh' } }] : []); } },
  };
}

test('seeding creates internal and manual defaults but no Google items without a connected location', async () => {
  const model = store();
  const result = await ensureChecklistItems({ workspace: 'workspace-a', updatedBy: 'owner-a', model, ...googleModels() });
  assert.equal(result.googleApplicable, false);
  assert.deepEqual(model.records.map((item) => item.key), DEFAULT_CHECKLIST_ITEMS.map((item) => item.key));
  assert.ok(model.records.every((item) => item.workspace === 'workspace-a'));
});

test('connected Google account and linked location enable Google-integrated checklist items', async () => {
  const model = store();
  const result = await ensureChecklistItems({ workspace: 'workspace-a', updatedBy: 'owner-a', model, ...googleModels({ connected: true }) });
  assert.equal(result.googleApplicable, true);
  assert.ok(model.records.some((item) => item.classification === 'GOOGLE_INTEGRATED'));
});

test('Google applicability requires a valid location link and workspace-owned usable credentials', async () => {
  let connectionFilter;
  const linkModel = {
    find: () => chain([{ googleConnection: 'connection-invalid-location', accountResource: 'accounts/account-1', locationResource: 'locations/location-1' }]),
  };
  const connectionModel = {
    find: (filter) => { connectionFilter = filter; return chain([]); },
  };
  assert.equal(await hasConnectedGoogleLocation('workspace-a', { linkModel, connectionModel }), false);
  assert.equal(connectionFilter, undefined, 'invalid location links must not reach the connection lookup');

  const validLinkModel = {
    find: () => chain([{ googleConnection: 'connection-foreign', accountResource: 'accounts/account-1', locationResource: 'accounts/account-1/locations/location-1' }]),
  };
  assert.equal(await hasConnectedGoogleLocation('workspace-a', { linkModel: validLinkModel, connectionModel }), false);
  assert.equal(connectionFilter.workspace, 'workspace-a');
  assert.equal(connectionFilter.$or, undefined);
  assert.deepEqual(connectionFilter.user, { $exists: true });
  assert.deepEqual(connectionFilter['credentials.access'], { $type: 'string', $ne: '' });
  assert.deepEqual(connectionFilter['credentials.refresh'], { $type: 'string', $ne: '' });
  assert.deepEqual(connectionFilter['credentials.expiresAt'], { $type: 'date' });
});

test('repeated seeding is idempotent and preserves existing progress, notes and assignments', async () => {
  const model = store([{ workspace: 'workspace-a', key: 'services_catalog', status: 'COMPLETED', notes: 'Reviewed last week', assignedTo: 'member-a', title: 'Old title', classification: 'INTERNAL', applicable: true }]);
  await ensureChecklistItems({ workspace: 'workspace-a', updatedBy: 'owner-a', model, ...googleModels() });
  await ensureChecklistItems({ workspace: 'workspace-a', updatedBy: 'owner-a', model, ...googleModels() });
  const matching = model.records.filter((item) => item.workspace === 'workspace-a' && item.key === 'services_catalog');
  assert.equal(matching.length, 1);
  assert.equal(matching[0].status, 'COMPLETED');
  assert.equal(matching[0].notes, 'Reviewed last week');
  assert.equal(matching[0].assignedTo, 'member-a');
  assert.equal(model.records.length, DEFAULT_CHECKLIST_ITEMS.length);
});

test('a unique-index duplicate-key race does not make checklist reads fail', async () => {
  const model = {
    bulkWrite: async () => {
      const error = new Error('duplicate workspace and key');
      error.code = 11000;
      throw error;
    },
  };
  await assert.doesNotReject(() => ensureChecklistItems({ workspace: 'workspace-a', updatedBy: 'owner-a', model, ...googleModels() }));
});

test('seeding remains workspace isolated', async () => {
  const model = store();
  await ensureChecklistItems({ workspace: 'workspace-a', updatedBy: 'owner-a', model, ...googleModels() });
  await ensureChecklistItems({ workspace: 'workspace-b', updatedBy: 'owner-b', model, ...googleModels() });
  assert.equal(model.records.filter((item) => item.workspace === 'workspace-a').length, DEFAULT_CHECKLIST_ITEMS.length);
  assert.equal(model.records.filter((item) => item.workspace === 'workspace-b').length, DEFAULT_CHECKLIST_ITEMS.length);
  assert.ok(model.records.every((item) => item.workspace === 'workspace-a' || item.workspace === 'workspace-b'));
});

test('backfill upserts every workspace without resetting existing progress', async () => {
  const model = store([{ workspace: 'workspace-b', key: 'content_calendar', status: 'IN_PROGRESS', notes: 'Planning launch', assignedTo: 'member-b' }]);
  const workspaceModel = { find: () => chain([{ _id: 'workspace-a', owner: 'owner-a' }, { _id: 'workspace-b', owner: 'owner-b' }]) };
  const result = await backfillChecklistItems({ workspaceModel, model, ...googleModels() });
  assert.equal(result.workspaces, 2);
  assert.equal(model.records.filter((item) => item.workspace === 'workspace-a').length, DEFAULT_CHECKLIST_ITEMS.length);
  const preserved = model.records.find((item) => item.workspace === 'workspace-b' && item.key === 'content_calendar');
  assert.equal(preserved.status, 'IN_PROGRESS');
  assert.equal(preserved.notes, 'Planning launch');
  assert.equal(preserved.assignedTo, 'member-b');
});

test('backfill dry-run reports missing keys and applicability changes without writing', async () => {
  const model = store([{ workspace: 'workspace-a', key: 'services_catalog', applicable: true }]);
  let writes = 0;
  model.bulkWrite = async () => { writes += 1; };
  const workspaceModel = { find: () => chain([{ _id: 'workspace-a' }, { _id: 'workspace-b' }]) };
  const result = await previewChecklistBackfill({ workspaceModel, model, ...googleModels() });
  assert.equal(result.workspaces, 2);
  assert.equal(result.missingItems, 5);
  assert.deepEqual(result.results[0].missingKeys, ['content_calendar', 'workspace_settings']);
  assert.deepEqual(result.results[1].missingKeys, DEFAULT_CHECKLIST_ITEMS.map((item) => item.key));
  assert.equal(writes, 0);
});

test('ChecklistItem retains the unique workspace and key index', () => {
  const index = ChecklistItem.schema.indexes().find(([keys]) => keys.workspace === 1 && keys.key === 1);
  assert.ok(index);
  assert.equal(index[1].unique, true);
});
