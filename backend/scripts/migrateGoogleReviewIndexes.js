import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { fileURLToPath } from 'node:url';
import GoogleReview from '../models/GoogleReview.js';
import { connectDatabase, disconnectDatabase } from '../config/db.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

export const OLD_INDEX = 'workspace_1_accountId_1_locationId_1_reviewId_1';
export const NEW_INDEX = 'workspace_1_googleConnection_1_accountId_1_locationId_1_reviewId_1';

const value = (item) => String(item);
const OLD_KEYS = [['workspace', 1], ['accountId', 1], ['locationId', 1], ['reviewId', 1]];
const NEW_KEYS = [['workspace', 1], ['googleConnection', 1], ['accountId', 1], ['locationId', 1], ['reviewId', 1]];
const exactKeys = (index, expected) => JSON.stringify(Object.entries(index?.key ?? {})) === JSON.stringify(expected);
const missingRequiredFields = (record) => ['workspace', 'googleConnection', 'accountId', 'locationId', 'reviewId'].filter((field) => record[field] == null || record[field] === '');

export async function migrateGoogleReviewIndexes({ collection = GoogleReview.collection, dryRun = true } = {}) {
  const records = await collection.find({}, { projection: { _id: 1, workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1 } }).toArray();
  const groups = new Map();
  const legacyRecords = [];
  const invalidRecords = [];
  for (const record of records) {
    const missing = missingRequiredFields(record);
    if (missing.length) { invalidRecords.push({ recordId: value(record._id), missing }); if (missing.includes('googleConnection')) legacyRecords.push(value(record._id)); continue; }
    // JSON encoding of the ordered tuple is unambiguous even when values contain delimiters.
    const key = JSON.stringify([record.workspace, record.googleConnection, record.accountId, record.locationId, record.reviewId].map(value));
    const list = groups.get(key) ?? [];
    list.push(record);
    groups.set(key, list);
  }
  const conflicts = [...groups].filter(([, list]) => list.length > 1).map(([key, list]) => ({ key, recordIds: list.map((record) => value(record._id)) }));
  const result = { dryRun, scanned: records.length, legacyRecords, invalidRecords, conflicts, blocked: false, createdIndex: false, droppedOldIndex: false };
  if (invalidRecords.length) { result.blocked = true; result.reason = 'review_records_missing_required_fields'; return result; }
  if (conflicts.length) { result.blocked = true; result.reason = 'duplicate_workspace_connection_location_review'; return result; }
  const indexes = typeof collection.indexes === 'function' ? await collection.indexes() : [];
  const oldIndex = indexes.find((index) => exactKeys(index, OLD_KEYS));
  const replacementCandidates = indexes.filter((index) => exactKeys(index, NEW_KEYS));
  const newIndex = replacementCandidates.find((index) => index.unique === true);
  const nonUniqueNewIndex = replacementCandidates.find((index) => index.unique !== true);
  result.indexes = { oldPresent: Boolean(oldIndex), newPresent: Boolean(newIndex), oldIndexName: oldIndex?.name ?? null, replacementIndexNames: replacementCandidates.map((index) => index.name ?? null), replacementUnique: newIndex ? true : nonUniqueNewIndex ? false : null };
  if (nonUniqueNewIndex && !newIndex) { result.blocked = true; result.reason = 'replacement_index_not_unique'; return result; }
  if (dryRun) {
    result.action = oldIndex ? (newIndex ? 'would_drop_old_index' : 'would_create_new_index_then_drop_old') : newIndex ? 'already_migrated' : 'would_create_new_index';
    result.wouldDrop = oldIndex?.name ?? null;
    return result;
  }
  if (!newIndex) {
    try {
      await collection.createIndex({ workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1 }, { unique: true, name: NEW_INDEX });
    } catch (error) {
      error.migrationStage = 'create_replacement_index';
      throw error;
    }
    result.createdIndex = true;
  }
  if (oldIndex) {
    try { await collection.dropIndex(oldIndex.name); result.droppedOldIndex = true; }
    catch (error) { error.migrationStage = 'drop_legacy_index'; throw error; }
  }
  result.action = 'migrated';
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dryRun = !process.argv.includes('--confirm');
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new Error('MONGODB_URI is required.');
  try {
    await connectDatabase(uri);
    const result = await migrateGoogleReviewIndexes({ dryRun });
    console.log(JSON.stringify(result, null, 2));
    if (result.blocked) process.exitCode = 2;
    else if (dryRun) console.log('DRY RUN: no indexes were changed. Re-run with --confirm only after reviewing this report.');
  } catch (error) {
    console.error(JSON.stringify({ blocked: true, reason: 'index_migration_failed', error: { name: error.name, message: error.message } }, null, 2));
    process.exitCode = 1;
  } finally { await disconnectDatabase().catch(() => {}); }
}
