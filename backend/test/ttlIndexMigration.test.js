import assert from 'node:assert/strict';
import test from 'node:test';
import OAuthAccessToken from '../models/OAuthAccessToken.js';
import OAuthAuthorizationCode from '../models/OAuthAuthorizationCode.js';
import OAuthRefreshToken from '../models/OAuthRefreshToken.js';
import InstagramOAuthState from '../models/InstagramOAuthState.js';
import { migrateTTLExpiresAtIndexes } from '../scripts/migrateTTLExpiresAtIndexes.js';

const target = { collection: 'oauthaccesstokens', name: 'expiresAt_1' };
const modelSchemas = [OAuthAccessToken, OAuthRefreshToken, OAuthAuthorizationCode, InstagramOAuthState];

function fakeDb(indexes) {
  const calls = [];
  return {
    calls,
    collection: (name) => ({ indexes: async () => indexes[name] ?? [] }),
    command: async (command) => { calls.push(command); indexes[target.collection][0].expireAfterSeconds = command.index.expireAfterSeconds; return { ok: 1 }; },
  };
}

test('TTL models define one expiresAt index and do not request a conflicting plain index', () => {
  for (const model of modelSchemas) {
    assert.equal(model.schema.path('expiresAt').options.index, undefined, `${model.modelName} must not define a second plain index`);
    const indexes = model.schema.indexes().filter(([key]) => key.expiresAt === 1 && Object.keys(key).length === 1);
    assert.equal(indexes.length, 1, `${model.modelName} must define one expiresAt index`);
    assert.equal(indexes[0][1].expireAfterSeconds, 0);
  }
});

test('TTL migration dry-run reports the exact legacy index without changing it', async () => {
  const indexes = { [target.collection]: [{ name: target.name, key: { expiresAt: 1 } }] };
  const db = fakeDb(indexes);
  const result = await migrateTTLExpiresAtIndexes({ db, targets: [target] });
  assert.equal(result.results[0].action, 'would_convert_to_ttl');
  assert.deepEqual(db.calls, []);
  assert.equal(indexes[target.collection][0].expireAfterSeconds, undefined);
});

test('TTL migration converts the existing index with collMod and is idempotent', async () => {
  const indexes = { [target.collection]: [{ name: target.name, key: { expiresAt: 1 } }] };
  const db = fakeDb(indexes);
  const migrated = await migrateTTLExpiresAtIndexes({ db, targets: [target], dryRun: false });
  assert.equal(migrated.results[0].action, 'converted_to_ttl');
  assert.deepEqual(db.calls, [{ collMod: target.collection, index: { name: target.name, expireAfterSeconds: 0 } }]);
  const repeated = await migrateTTLExpiresAtIndexes({ db, targets: [target], dryRun: false });
  assert.equal(repeated.results[0].action, 'already_ttl');
  assert.equal(db.calls.length, 1);
});

test('TTL migration blocks unexpected same-key index definitions instead of dropping anything', async () => {
  const indexes = { [target.collection]: [{ name: 'custom_expires', key: { expiresAt: 1 } }] };
  const db = fakeDb(indexes);
  await assert.rejects(() => migrateTTLExpiresAtIndexes({ db, targets: [target], dryRun: false }), (error) => error.code === 'ttl_index_definition_unexpected' && error.reason === 'index_name_mismatch');
  assert.deepEqual(db.calls, []);
});
