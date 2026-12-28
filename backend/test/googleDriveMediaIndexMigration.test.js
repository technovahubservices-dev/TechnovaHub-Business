import assert from 'node:assert/strict';
import test from 'node:test';
import GoogleDriveMedia from '../models/GoogleDriveMedia.js';
import { GENERATION_KEY_INDEX_NAME, GENERATION_KEY_PARTIAL_FILTER, LEGACY_GENERATION_KEY_INDEX_NAME } from '../models/googleDriveMediaIndexes.js';
import { GOOGLE_DRIVE_MEDIA_INDEXES, inspectGoogleDriveMediaIndexes, migrateGoogleDriveMediaIndexes } from '../scripts/migrateGoogleDriveMediaIndexes.js';

function fakeCollection(records = [], indexes = []) {
  const calls = [];
  return {
    collectionName: 'googledrivemedias',
    calls,
    find: () => ({ toArray: async () => records }),
    indexes: async () => indexes,
    createIndex: async (key, options) => { calls.push({ key, options }); indexes.push({ key, ...options }); return options.name; },
    dropIndex: async (name) => { calls.push({ dropIndex: name }); indexes = indexes.filter((index) => index.name !== name); return name; },
  };
}

const media = (overrides = {}) => ({
  _id: `media-${Math.random()}`,
  workspace: 'workspace-1',
  googleConnection: 'connection-1',
  folderId: 'folder-1',
  driveFileId: `drive-${Math.random()}`,
  batchId: 'batch-1',
  filename: 'photo.jpg',
  mimeType: 'image/jpeg',
  source: 'GMBOT',
  status: 'AVAILABLE',
  ...overrides,
});

test('GoogleDriveMedia retains the three intended unique indexes', () => {
  const indexes = GoogleDriveMedia.schema.indexes();
  for (const expected of GOOGLE_DRIVE_MEDIA_INDEXES) {
    const match = indexes.find(([key, options]) => JSON.stringify(key) === JSON.stringify(expected.key));
    assert.ok(match, expected.name);
    assert.equal(match[1].unique, true);
    assert.equal(Boolean(match[1].sparse), Boolean(expected.sparse));
    assert.deepEqual(match[1].partialFilterExpression ?? null, expected.partialFilterExpression ?? null);
  }
});

test('generationKey partial index excludes null, missing, and empty values', async () => {
  const records = [
    media({ _id: 'null-a', generationKey: null }),
    media({ _id: 'null-b', generationKey: null }),
    media({ _id: 'missing-a' }),
    media({ _id: 'missing-b' }),
    media({ _id: 'empty-a', generationKey: '' }),
    media({ _id: 'empty-b', generationKey: '' }),
  ];
  const report = await inspectGoogleDriveMediaIndexes({ collection: fakeCollection(records) });
  assert.equal(report.conflicts.some((item) => item.index === GENERATION_KEY_INDEX_NAME), false);
  assert.deepEqual(GENERATION_KEY_PARTIAL_FILTER, { generationKey: { $type: 'string', $gt: '' } });
});

test('generationKey partial index reports duplicate non-empty values within a workspace', async () => {
  const report = await inspectGoogleDriveMediaIndexes({ collection: fakeCollection([
    media({ _id: 'generation-a', generationKey: 'slot-1' }),
    media({ _id: 'generation-b', generationKey: 'slot-1' }),
    media({ _id: 'generation-other-workspace', workspace: 'workspace-2', generationKey: 'slot-1' }),
  ]) });
  const conflict = report.conflicts.find((item) => item.index === GENERATION_KEY_INDEX_NAME);
  assert.deepEqual(conflict.key, { workspace: 'workspace-1', generationKey: 'slot-1' });
  assert.deepEqual(conflict.documents.map((item) => item._id), ['generation-a', 'generation-b']);
});

test('media index inspection reports duplicate drive and generation identities with preservation metadata', async () => {
  const first = media({ _id: 'media-a', driveFileId: 'drive-duplicate', generationKey: 'generation-duplicate', status: 'PENDING_REVIEW', publicationId: 'publication-a' });
  const second = media({ _id: 'media-b', driveFileId: 'drive-duplicate', generationKey: 'generation-duplicate', status: 'AVAILABLE', publicationId: 'publication-b' });
  const report = await inspectGoogleDriveMediaIndexes({ collection: fakeCollection([first, second]) });
  assert.equal(report.conflicts.some((item) => item.index === 'driveFileId_1'), true);
  assert.equal(report.conflicts.some((item) => item.index === GENERATION_KEY_INDEX_NAME), true);
  const generationConflict = report.conflicts.find((item) => item.index === GENERATION_KEY_INDEX_NAME);
  assert.deepEqual(generationConflict.documents.map((item) => item._id), ['media-a', 'media-b']);
  assert.equal(generationConflict.documents[0].status, 'PENDING_REVIEW');
  assert.equal(generationConflict.documents[1].publicationId, 'publication-b');
});

test('duplicate media identities block migration without deletes, updates, drops or weakened indexes', async () => {
  const collection = fakeCollection([media({ driveFileId: 'same-drive' }), media({ driveFileId: 'same-drive' })]);
  const result = await migrateGoogleDriveMediaIndexes({ collection, dryRun: false });
  assert.equal(result.blocked, true);
  assert.equal(result.reason, 'duplicate_google_drive_media_identity');
  assert.deepEqual(collection.calls, []);
});

test('clean media index migration is dry-run safe and confirm mode only creates missing indexes', async () => {
  const existing = [{ name: 'driveFileId_1', key: { driveFileId: 1 }, unique: true }];
  const dryRunCollection = fakeCollection([media()], existing.map((index) => ({ ...index })));
  const dryRun = await migrateGoogleDriveMediaIndexes({ collection: dryRunCollection });
  assert.deepEqual(dryRun.wouldCreate, ['workspace_1_batchId_1_driveFileId_1', GENERATION_KEY_INDEX_NAME]);
  assert.deepEqual(dryRunCollection.calls, []);

  const confirmCollection = fakeCollection([media()], existing.map((index) => ({ ...index })));
  const confirmed = await migrateGoogleDriveMediaIndexes({ collection: confirmCollection, dryRun: false });
  assert.deepEqual(confirmed.createdIndexes, ['workspace_1_batchId_1_driveFileId_1', GENERATION_KEY_INDEX_NAME]);
  assert.equal(confirmCollection.calls.length, 2);
});

test('legacy sparse generation index is replaced only after a conflict-free dry run', async () => {
  const oldIndex = { name: LEGACY_GENERATION_KEY_INDEX_NAME, key: { workspace: 1, generationKey: 1 }, unique: true, sparse: true };
  const dryRunCollection = fakeCollection([media({ generationKey: 'slot-1' })], [oldIndex]);
  const dryRun = await migrateGoogleDriveMediaIndexes({ collection: dryRunCollection });
  assert.equal(dryRun.blocked, undefined);
  assert.deepEqual(dryRun.wouldCreate, ['driveFileId_1', 'workspace_1_batchId_1_driveFileId_1', GENERATION_KEY_INDEX_NAME]);
  assert.equal(dryRun.wouldDrop, LEGACY_GENERATION_KEY_INDEX_NAME);
  assert.deepEqual(dryRunCollection.calls, []);

  const confirmedCollection = fakeCollection([media({ generationKey: 'slot-1' })], [{ ...oldIndex }]);
  const confirmed = await migrateGoogleDriveMediaIndexes({ collection: confirmedCollection, dryRun: false });
  assert.deepEqual(confirmed.createdIndexes, ['driveFileId_1', 'workspace_1_batchId_1_driveFileId_1', GENERATION_KEY_INDEX_NAME]);
  assert.deepEqual(confirmed.droppedIndexes, [LEGACY_GENERATION_KEY_INDEX_NAME]);
  assert.equal(confirmedCollection.calls.length, 4);
  assert.equal(confirmedCollection.calls[2].options.partialFilterExpression.generationKey.$gt, '');

  const rerun = await migrateGoogleDriveMediaIndexes({ collection: confirmedCollection, dryRun: false });
  assert.deepEqual(rerun.createdIndexes, []);
  assert.equal(rerun.droppedIndexes, undefined);
  assert.equal(rerun.action, 'already_migrated');
});

test('legacy sparse generation index replacement blocks duplicate meaningful keys before any index changes', async () => {
  const collection = fakeCollection([
    media({ _id: 'duplicate-a', generationKey: 'slot-1' }),
    media({ _id: 'duplicate-b', generationKey: 'slot-1' }),
    media({ _id: 'null-a', generationKey: null }),
    media({ _id: 'null-b', generationKey: null }),
  ], [{ name: LEGACY_GENERATION_KEY_INDEX_NAME, key: { workspace: 1, generationKey: 1 }, unique: true, sparse: true }]);
  const result = await migrateGoogleDriveMediaIndexes({ collection, dryRun: false });
  assert.equal(result.blocked, true);
  assert.equal(result.reason, 'duplicate_meaningful_generation_keys');
  assert.deepEqual(collection.calls, []);
});

test('unexpected existing media index definitions block migration instead of dropping them', async () => {
  const collection = fakeCollection([], [{ name: 'driveFileId_1', key: { driveFileId: 1 }, unique: false }]);
  const result = await migrateGoogleDriveMediaIndexes({ collection, dryRun: false });
  assert.equal(result.blocked, true);
  assert.equal(result.reason, 'unexpected_google_drive_media_index_definition');
  assert.equal(collection.calls.length, 0);
});
