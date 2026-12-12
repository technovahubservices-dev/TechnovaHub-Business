import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import ReviewProcessingClaim, { REVIEW_PROCESSING_CLAIM_IDENTITY_INDEX } from '../models/ReviewProcessingClaim.js';
import { connectDatabase, disconnectDatabase } from '../config/db.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

export const OLD_INDEX = 'workspace_1_accountId_1_locationId_1_reviewId_1_operationVersion_1';
export const NEW_INDEX = REVIEW_PROCESSING_CLAIM_IDENTITY_INDEX;
export const OPERATION_KEY_INDEX = 'operationKey_1';
export const OLD_KEY = { workspace: 1, accountId: 1, locationId: 1, reviewId: 1, operationVersion: 1 };
export const NEW_KEY = { workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1, operationVersion: 1 };

const sameKey = (left = {}, right = {}) => {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
};
const value = (item) => item == null ? null : String(item);
const identityKey = (record) => JSON.stringify([
  value(record.workspace),
  value(record.googleConnection),
  value(record.accountId),
  value(record.locationId),
  value(record.reviewId),
  value(record.operationVersion ?? 'v1'),
]);
const summarizeIndexes = (indexes) => indexes.map((item) => ({ name: item.name, key: item.key, unique: item.unique === true }));

function inspectTargetIndex(indexes, expectedKey, expectedName) {
  const exact = indexes.filter((item) => sameKey(item.key, expectedKey));
  const named = indexes.find((item) => item.name === expectedName);
  const unexpected = [
    ...exact.filter((item) => item.name !== expectedName || item.unique !== true),
    ...(named && (!sameKey(named.key, expectedKey) || named.unique !== true) ? [named] : []),
  ].filter((item, index, all) => all.findIndex((candidate) => candidate.name === item.name) === index);
  return { exact, named, unexpected };
}

export async function migrateReviewProcessingClaimIndexes({ collection = ReviewProcessingClaim.collection, dryRun = true } = {}) {
  const indexes = typeof collection.indexes === 'function' ? await collection.indexes() : [];
  const operationKey = indexes.find((item) => item.name === OPERATION_KEY_INDEX && sameKey(item.key, { operationKey: 1 }) && item.unique === true);
  const old = inspectTargetIndex(indexes, OLD_KEY, OLD_INDEX);
  const replacement = inspectTargetIndex(indexes, NEW_KEY, NEW_INDEX);
  const unexpected = [
    ...old.unexpected.map((item) => ({ name: item.name, key: item.key, reason: 'legacy_index_definition' })),
    ...replacement.unexpected.map((item) => ({ name: item.name, key: item.key, unique: item.unique ?? false, reason: 'replacement_index_definition' })),
  ];
  const result = {
    dryRun,
    scanned: 0,
    legacyRecords: [],
    conflicts: [],
    indexes: {
      operationKeyPresent: Boolean(operationKey),
      oldPresent: Boolean(old.named),
      newPresent: Boolean(replacement.named && sameKey(replacement.named.key, NEW_KEY) && replacement.named.unique === true),
      oldIndexName: old.named?.name ?? null,
      newIndexName: replacement.named?.name ?? null,
    },
    beforeIndexes: summarizeIndexes(indexes),
    afterIndexes: null,
    unexpectedIndexes: unexpected,
    createdIndex: false,
    droppedOldIndex: false,
    blocked: false,
  };

  if (!operationKey) {
    result.blocked = true;
    result.reason = 'operation_key_index_missing_or_invalid';
    return result;
  }
  if (unexpected.length) {
    result.blocked = true;
    result.reason = 'unexpected_target_index_definition';
    return result;
  }

  const records = await collection.find({}, { projection: { _id: 1, workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1, operationVersion: 1 } }).toArray();
  result.scanned = records.length;
  const groups = new Map();
  for (const record of records) {
    if (record.googleConnection == null) result.legacyRecords.push(value(record._id));
    const key = identityKey(record);
    const list = groups.get(key) ?? [];
    list.push(record);
    groups.set(key, list);
  }
  for (const [key, list] of groups) {
    if (list.length > 1) result.conflicts.push({ key, recordIds: list.map((record) => value(record._id)) });
  }
  if (result.conflicts.length) {
    result.blocked = true;
    result.reason = 'duplicate_workspace_connection_account_location_review_operation';
    return result;
  }

  const hasNew = result.indexes.newPresent;
  const hasOld = result.indexes.oldPresent;
  if (dryRun) {
    result.wouldCreate = !hasNew;
    result.wouldDrop = hasOld ? old.named.name : null;
    result.action = hasOld ? (hasNew ? 'would_drop_old_index' : 'would_create_new_index_then_drop_old') : (hasNew ? 'already_migrated' : 'would_create_new_index');
    return result;
  }

  if (!hasNew) {
    try {
      await collection.createIndex(NEW_KEY, { unique: true, name: NEW_INDEX });
    } catch (error) {
      error.migrationStage = 'create_replacement_index';
      throw error;
    }
    result.createdIndex = true;
  }
  if (hasOld) {
    try {
      await collection.dropIndex(old.named.name);
    } catch (error) {
      error.migrationStage = 'drop_legacy_index';
      throw error;
    }
    result.droppedOldIndex = true;
  }
  result.afterIndexes = typeof collection.indexes === 'function' ? summarizeIndexes(await collection.indexes()) : null;
  result.action = hasOld || result.createdIndex ? 'migrated' : 'already_migrated';
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dryRun = !process.argv.includes('--confirm');
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new Error('MONGODB_URI is required.');
  try {
    await connectDatabase(uri);
    const result = await migrateReviewProcessingClaimIndexes({ dryRun });
    console.log(JSON.stringify(result, null, 2));
    if (result.blocked) process.exitCode = 2;
    else if (dryRun) console.log('DRY RUN: no indexes were changed. Re-run with --confirm only after reviewing this report.');
  } catch (error) {
    console.error(JSON.stringify({ blocked: true, reason: 'index_migration_failed', error: { name: error.name, message: error.message, stage: error.migrationStage ?? null } }, null, 2));
    process.exitCode = 1;
  } finally {
    await disconnectDatabase().catch(() => {});
  }
}
