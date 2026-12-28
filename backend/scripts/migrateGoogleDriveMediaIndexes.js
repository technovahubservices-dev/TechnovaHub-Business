import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import GoogleDriveMedia from '../models/GoogleDriveMedia.js';
import {
  GENERATION_KEY_INDEX_NAME,
  GOOGLE_DRIVE_MEDIA_GENERATION_INDEX,
  LEGACY_GENERATION_KEY_INDEX_NAME,
} from '../models/googleDriveMediaIndexes.js';
import { connectDatabase, disconnectDatabase } from '../config/db.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

export const GOOGLE_DRIVE_MEDIA_INDEXES = Object.freeze([
  { name: 'driveFileId_1', key: { driveFileId: 1 }, unique: true },
  { name: 'workspace_1_batchId_1_driveFileId_1', key: { workspace: 1, batchId: 1, driveFileId: 1 }, unique: true },
  GOOGLE_DRIVE_MEDIA_GENERATION_INDEX,
]);

const projection = {
  _id: 1,
  workspace: 1,
  googleConnection: 1,
  folderId: 1,
  driveFileId: 1,
  batchId: 1,
  generationKey: 1,
  filename: 1,
  mimeType: 1,
  source: 1,
  status: 1,
  reviewedBy: 1,
  reviewedAt: 1,
  rejectionReason: 1,
  publicationId: 1,
  reservationToken: 1,
  reservedAt: 1,
  publishedAt: 1,
  createdAt: 1,
  updatedAt: 1,
};

const sameKey = (left = {}, right = {}) => Object.keys(left).length === Object.keys(right).length
  && Object.keys(left).every((key, index) => key === Object.keys(right)[index] && left[key] === right[key]);
const canonical = (item) => {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  return Object.fromEntries(Object.keys(item).sort().map((key) => [key, canonical(item[key])]));
};
const sameFilter = (left, right) => JSON.stringify(canonical(left ?? null)) === JSON.stringify(canonical(right ?? null));
const value = (item) => item == null ? null : String(item);
const hasOwn = (record, field) => Object.prototype.hasOwnProperty.call(record, field);
const summary = (record) => Object.fromEntries(Object.keys(projection).filter((field) => field !== '_id' && record[field] !== undefined).map((field) => [field, value(record[field])]));

function hasIndexedGenerationKey(record) {
  return typeof record.generationKey === 'string' && record.generationKey.length > 0;
}

function duplicateGroups(records, definition) {
  const groups = new Map();
  for (const record of records) {
    if (definition.name === GENERATION_KEY_INDEX_NAME && !hasIndexedGenerationKey(record)) continue;
    if (definition.sparse && !definition.keyFields.every((field) => hasOwn(record, field))) continue;
    const key = definition.keyFields.map((field) => value(record[field]));
    const groupKey = JSON.stringify(key);
    const rows = groups.get(groupKey) ?? { key: Object.fromEntries(definition.keyFields.map((field, index) => [field, key[index]])), documents: [] };
    rows.documents.push({ _id: value(record._id), ...summary(record) });
    groups.set(groupKey, rows);
  }
  return [...groups.values()].filter((group) => group.documents.length > 1);
}

function definitionsWithFields() {
  return GOOGLE_DRIVE_MEDIA_INDEXES.map((definition) => ({
    ...definition,
    keyFields: Object.keys(definition.key),
  }));
}

function unexpectedIndex(definition, index, reason) {
  return {
    name: index?.name ?? definition.name,
    key: index?.key ?? definition.key,
    reason,
  };
}

function inspectIndexDefinitions(indexes) {
  const unexpected = [];
  const state = [];
  const legacyGenerationIndex = indexes.find((index) => index.name === LEGACY_GENERATION_KEY_INDEX_NAME
    && sameKey(index.key, GOOGLE_DRIVE_MEDIA_GENERATION_INDEX.key)
    && index.unique === true
    && index.sparse === true
    && !index.partialFilterExpression);
  for (const definition of GOOGLE_DRIVE_MEDIA_INDEXES) {
    const named = indexes.find((index) => index.name === definition.name);
    if (named && !sameKey(named.key, definition.key)) {
      unexpected.push(unexpectedIndex(definition, named, 'named_index_key_mismatch'));
      continue;
    }
    const matching = indexes.filter((index) => sameKey(index.key, definition.key) && index !== legacyGenerationIndex);
    if (matching.length > 1) {
      unexpected.push(unexpectedIndex(definition, matching[1], 'multiple_same_key_indexes'));
      continue;
    }
    const current = matching[0];
    if (!current) {
      state.push({ ...definition, action: 'missing' });
      continue;
    }
    if (current.name !== definition.name) unexpected.push(unexpectedIndex(definition, current, 'index_name_mismatch'));
    if (current.unique !== true
      || Boolean(current.sparse) !== Boolean(definition.sparse)
      || !sameFilter(current.partialFilterExpression, definition.partialFilterExpression)) {
      unexpected.push(unexpectedIndex(definition, current, 'index_options_mismatch'));
    }
    state.push({ ...definition, action: 'present' });
  }
  return { state, unexpected };
}

function inspectLegacyGenerationIndex(indexes) {
  const named = indexes.find((index) => index.name === LEGACY_GENERATION_KEY_INDEX_NAME);
  if (!named) return null;
  if (!sameKey(named.key, GOOGLE_DRIVE_MEDIA_GENERATION_INDEX.key)) {
    return unexpectedIndex(GOOGLE_DRIVE_MEDIA_GENERATION_INDEX, named, 'legacy_generation_index_key_mismatch');
  }
  if (named.unique !== true || named.sparse !== true || named.partialFilterExpression) {
    return unexpectedIndex(GOOGLE_DRIVE_MEDIA_GENERATION_INDEX, named, 'legacy_generation_index_options_mismatch');
  }
  return { name: named.name, key: named.key, unique: named.unique, sparse: named.sparse, legacy: true };
}

export async function inspectGoogleDriveMediaIndexes({ collection = GoogleDriveMedia.collection } = {}) {
  if (!collection?.find || typeof collection.indexes !== 'function') throw new Error('A GoogleDriveMedia collection is required.');
  const records = await collection.find({}, { projection }).toArray();
  const definitions = definitionsWithFields();
  const conflicts = definitions.flatMap((definition) => duplicateGroups(records, definition).map((group) => ({ index: definition.name, keyPattern: definition.key, ...group })));
  const indexes = await collection.indexes();
  const indexInspection = inspectIndexDefinitions(indexes);
  const legacyGenerationIndex = inspectLegacyGenerationIndex(indexes);
  if (legacyGenerationIndex?.reason) indexInspection.unexpected.push(legacyGenerationIndex);
  else indexInspection.legacyGenerationIndex = legacyGenerationIndex;
  return {
    collection: collection.collectionName || collection.name || 'googledrivemedias',
    recordCount: records.length,
    conflicts,
    indexes: indexInspection,
  };
}

export async function migrateGoogleDriveMediaIndexes({ collection = GoogleDriveMedia.collection, dryRun = true } = {}) {
  let inspection;
  try {
    inspection = await inspectGoogleDriveMediaIndexes({ collection });
  } catch (error) {
    error.migrationStage = 'inspect_google_drive_media';
    throw error;
  }
  const result = { dryRun, ...inspection, createdIndexes: [] };
  if (inspection.conflicts.length) {
    result.blocked = true;
    result.reason = inspection.conflicts.some((item) => item.index === GENERATION_KEY_INDEX_NAME)
      ? 'duplicate_meaningful_generation_keys'
      : 'duplicate_google_drive_media_identity';
    return result;
  }
  if (inspection.indexes.unexpected.length) {
    result.blocked = true;
    result.reason = 'unexpected_google_drive_media_index_definition';
    return result;
  }
  const missing = inspection.indexes.state.filter((index) => index.action === 'missing');
  const legacyGenerationIndex = inspection.indexes.legacyGenerationIndex;
  if (dryRun) {
    result.wouldCreate = missing.map((index) => index.name);
    result.wouldDrop = legacyGenerationIndex?.name ?? null;
    result.action = legacyGenerationIndex
      ? (missing.some((index) => index.name === GENERATION_KEY_INDEX_NAME) ? 'would_create_partial_index_then_drop_legacy' : 'would_drop_legacy_generation_index')
      : (missing.length ? 'would_create_missing_indexes' : 'already_migrated');
    return result;
  }
  for (const index of missing) {
    try {
      await collection.createIndex(index.key, {
        unique: index.unique,
        ...(index.sparse ? { sparse: true } : {}),
        ...(index.partialFilterExpression ? { partialFilterExpression: index.partialFilterExpression } : {}),
        name: index.name,
      });
      result.createdIndexes.push(index.name);
    } catch (error) {
      error.migrationStage = 'create_google_drive_media_index';
      error.index = index.name;
      throw error;
    }
  }
  if (legacyGenerationIndex) {
    try {
      await collection.dropIndex(legacyGenerationIndex.name);
      result.droppedIndexes = [legacyGenerationIndex.name];
    } catch (error) {
      error.migrationStage = 'drop_legacy_generation_key_index';
      throw error;
    }
  }
  result.action = result.createdIndexes.length || result.droppedIndexes?.length ? 'migrated' : 'already_migrated';
  result.afterIndexes = await collection.indexes();
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dryRun = !process.argv.includes('--confirm');
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new Error('MONGODB_URI is required.');
  try {
    await connectDatabase(uri);
    const result = await migrateGoogleDriveMediaIndexes({ dryRun });
    console.log(JSON.stringify(result, null, 2));
    if (result.blocked) process.exitCode = 2;
    else if (dryRun) console.log('DRY RUN: no indexes were changed. Re-run with --confirm only after reviewing this report.');
  } catch (error) {
    console.error(JSON.stringify({ blocked: true, reason: 'google_drive_media_index_migration_failed', error: { name: error.name, message: error.message, index: error.index ?? null, stage: error.migrationStage ?? null } }, null, 2));
    process.exitCode = 1;
  } finally {
    await disconnectDatabase().catch(() => {});
  }
}
