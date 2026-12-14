import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { fileURLToPath } from 'node:url';
import ClientReport from '../models/ClientReport.js';
import { connectDatabase, disconnectDatabase } from '../config/db.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

export const OLD_INDEX = 'workspace_1_month_1';
export const NEW_INDEX = 'workspace_1_month_1_locationId_1';
export const OLD_INDEX_KEY = Object.freeze({ workspace: 1, month: 1 });
export const NEW_INDEX_KEY = Object.freeze({ workspace: 1, month: 1, locationId: 1 });

const id = (value) => String(value);

const exactKey = (actual, expected) => {
  const actualEntries = Object.entries(actual ?? {});
  const expectedEntries = Object.entries(expected);
  return actualEntries.length === expectedEntries.length
    && actualEntries.every(([field, direction], index) => {
      const [expectedField, expectedDirection] = expectedEntries[index];
      return field === expectedField && direction === expectedDirection;
    });
};

const indexMatches = (index, expectedKey) => exactKey(index?.key, expectedKey) && index?.unique === true;

const keyPart = (value) => {
  if (value === undefined) return { type: 'undefined' };
  if (value === null) return { type: 'null' };
  if (value && typeof value === 'object' && typeof value.toHexString === 'function') {
    return { type: 'objectId', value: value.toHexString() };
  }
  return { type: typeof value, value: String(value) };
};

const duplicateKey = (record) => JSON.stringify([
  keyPart(record.workspace),
  keyPart(record.month),
  record.locationId == null || record.locationId === ''
    ? { type: 'legacy-location' }
    : keyPart(record.locationId),
]);

const indexIssue = (index, expectedName, expectedKey) => ({
  name: index.name ?? null,
  expectedName,
  key: index.key ?? {},
  unique: index.unique === true,
  expectedKey,
  expectedUnique: true,
});

export async function migrateClientReportIndexes({ collection = ClientReport.collection, dryRun = true } = {}) {
  const records = await collection.find({}, { projection: { _id: 1, workspace: 1, month: 1, locationId: 1 } }).toArray();
  const groups = new Map();
  const legacyRecords = [];
  const conflicts = [];
  for (const record of records) {
    const key = duplicateKey(record);
    const list = groups.get(key) || [];
    list.push(record);
    groups.set(key, list);
    if (record.locationId == null || record.locationId === '') legacyRecords.push(id(record._id));
  }
  for (const [key, list] of groups) if (list.length > 1) conflicts.push({ key, recordIds: list.map((record) => id(record._id)) });
  const result = { dryRun, scanned: records.length, legacyRecords, conflicts, createdIndex: false, droppedOldIndex: false, blocked: false };
  if (conflicts.length) {
    result.blocked = true;
    result.reason = 'duplicate_workspace_month_location';
    return result;
  }
  const existing = typeof collection.indexes === 'function' ? await collection.indexes() : [];
  const issues = [];
  for (const index of existing) {
    if (index.name === NEW_INDEX && !indexMatches(index, NEW_INDEX_KEY)) {
      issues.push(indexIssue(index, NEW_INDEX, NEW_INDEX_KEY));
    }
    if (index.name === OLD_INDEX && !indexMatches(index, OLD_INDEX_KEY)) {
      issues.push(indexIssue(index, OLD_INDEX, OLD_INDEX_KEY));
    }
    if (exactKey(index.key, NEW_INDEX_KEY) && index.unique !== true) {
      issues.push(indexIssue(index, NEW_INDEX, NEW_INDEX_KEY));
    }
    if (exactKey(index.key, OLD_INDEX_KEY) && index.unique !== true) {
      issues.push(indexIssue(index, OLD_INDEX, OLD_INDEX_KEY));
    }
  }
  const newIndexes = existing.filter((index) => indexMatches(index, NEW_INDEX_KEY));
  const oldIndexes = existing.filter((index) => indexMatches(index, OLD_INDEX_KEY));
  if (newIndexes.length > 1 || oldIndexes.length > 1) {
    issues.push({
      reason: 'ambiguous_exact_index_candidates',
      replacementCandidates: newIndexes.map((index) => index.name ?? null),
      legacyCandidates: oldIndexes.map((index) => index.name ?? null),
    });
  }
  const newIndex = newIndexes[0];
  const oldIndex = oldIndexes[0];
  const hasNew = Boolean(newIndex);
  const hasOld = Boolean(oldIndex);
  result.indexes = { newPresent: hasNew, oldPresent: hasOld, oldIndexName: oldIndex?.name ?? null };
  if (issues.length) {
    result.blocked = true;
    result.reason = 'invalid_index_definition';
    result.indexIssues = issues;
    return result;
  }
  if (!hasNew && !dryRun) {
    await collection.createIndex({ workspace: 1, month: 1, locationId: 1 }, { unique: true, name: NEW_INDEX });
    result.createdIndex = true;
  } else result.createdIndex = hasNew;
  if (dryRun) {
    result.wouldDrop = hasOld ? oldIndex.name : null;
    result.action = hasOld ? (hasNew ? 'would_drop_old_index' : 'would_create_new_index_then_drop_old') : (hasNew ? 'already_migrated' : 'would_create_new_index');
    return result;
  }
  if (hasOld) {
    await collection.dropIndex(oldIndex.name);
    result.droppedOldIndex = true;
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
    const result = await migrateClientReportIndexes({ dryRun });
    console.log(JSON.stringify(result, null, 2));
    if (result.blocked) process.exitCode = 2;
    else if (dryRun) console.log('DRY RUN: no indexes were changed. Re-run with --confirm only after reviewing this report.');
  } catch (error) {
    console.error(JSON.stringify({ blocked: true, reason: 'index_migration_failed', error: { name: error.name, message: error.message } }, null, 2));
    process.exitCode = 1;
  } finally {
    await disconnectDatabase().catch(() => {});
  }
}
