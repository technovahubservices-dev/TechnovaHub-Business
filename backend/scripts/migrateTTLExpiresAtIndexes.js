import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/db.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

export const TTL_INDEX_TARGETS = Object.freeze([
  { collection: 'workspaceinvitations', name: 'expiresAt_1' },
  { collection: 'reviewsynclocks', name: 'expiresAt_1' },
  { collection: 'oauthauthorizationcodes', name: 'expiresAt_1' },
  { collection: 'oauthaccesstokens', name: 'expiresAt_1' },
  { collection: 'oauthrefreshtokens', name: 'expiresAt_1' },
  { collection: 'instagramoauthstates', name: 'expiresAt_1' },
]);

const expectedKey = { expiresAt: 1 };
const sameKey = (left = {}, right = {}) => Object.keys(left).length === Object.keys(right).length
  && Object.keys(left).every((key, index) => key === Object.keys(right)[index] && left[key] === right[key]);
const missingNamespace = (error) => error?.code === 26 || error?.codeName === 'NamespaceNotFound';
const unexpectedIndex = (target, index, reason) => Object.assign(new Error(`Unexpected ${target.collection} index definition for ${target.name}.`), {
  code: 'ttl_index_definition_unexpected',
  migrationStage: 'inspect_indexes',
  collection: target.collection,
  index: index?.name ?? target.name,
  reason,
});

function safeExistingIndex(index, target) {
  if (index.name !== target.name) throw unexpectedIndex(target, index, 'index_name_mismatch');
  if (index.unique === true || index.sparse === true || index.partialFilterExpression || index.collation) {
    throw unexpectedIndex(target, index, 'unsupported_index_options');
  }
  return index;
}

export async function migrateTTLExpiresAtIndexes({ db = mongoose.connection.db, dryRun = true, targets = TTL_INDEX_TARGETS } = {}) {
  if (!db?.collection || typeof db.command !== 'function') throw new Error('A connected MongoDB database is required for TTL index migration.');
  const results = [];
  for (const target of targets) {
    let indexes;
    try {
      indexes = await db.collection(target.collection).indexes();
    } catch (error) {
      if (missingNamespace(error)) {
        results.push({ collection: target.collection, action: 'collection_missing' });
        continue;
      }
      error.migrationStage = 'inspect_indexes';
      error.collection = target.collection;
      throw error;
    }
    const named = indexes.find((index) => index.name === target.name);
    if (named && !sameKey(named.key, expectedKey)) throw unexpectedIndex(target, named, 'named_index_key_mismatch');
    const matching = indexes.filter((index) => sameKey(index.key, expectedKey));
    if (matching.length > 1) throw unexpectedIndex(target, matching[1], 'multiple_expires_at_indexes');
    const current = matching[0];
    if (!current) {
      results.push({ collection: target.collection, action: 'no_matching_index' });
      continue;
    }
    safeExistingIndex(current, target);
    if (current.expireAfterSeconds === 0) {
      results.push({ collection: target.collection, index: current.name, action: 'already_ttl' });
      continue;
    }
    const result = { collection: target.collection, index: current.name, action: dryRun ? 'would_convert_to_ttl' : 'converted_to_ttl' };
    if (!dryRun) {
      try {
        await db.command({ collMod: target.collection, index: { name: current.name, expireAfterSeconds: 0 } });
      } catch (error) {
        error.migrationStage = 'convert_to_ttl';
        error.collection = target.collection;
        throw error;
      }
    }
    results.push(result);
  }
  return { dryRun, results };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dryRun = !process.argv.includes('--confirm');
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new Error('MONGODB_URI is required.');
  try {
    await connectDatabase(uri);
    const result = await migrateTTLExpiresAtIndexes({ dryRun });
    console.log(JSON.stringify(result, null, 2));
    if (dryRun) console.log('DRY RUN: no indexes were changed. Re-run with --confirm only after reviewing this report.');
  } catch (error) {
    console.error(JSON.stringify({ blocked: true, reason: 'ttl_index_migration_failed', error: { name: error.name, message: error.message, collection: error.collection ?? null, stage: error.migrationStage ?? null } }, null, 2));
    process.exitCode = 1;
  } finally {
    await disconnectDatabase().catch(() => {});
  }
}
