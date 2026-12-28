import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldRetryDatabaseInitialization } from '../config/db.js';

test('database initialization retries connection failures', () => {
  assert.equal(shouldRetryDatabaseInitialization(Object.assign(new Error('server selection failed'), { name: 'MongoServerSelectionError' })), true);
  assert.equal(shouldRetryDatabaseInitialization(Object.assign(new Error('wrapped connection failure'), { cause: Object.assign(new Error('network'), { name: 'MongoNetworkError' }) })), true);
});

test('database initialization stops retrying permanent index conflicts', () => {
  assert.equal(shouldRetryDatabaseInitialization(Object.assign(new Error('Index build failed: duplicate key'), { name: 'MongoServerError', code: 11000 })), false);
  assert.equal(shouldRetryDatabaseInitialization(Object.assign(new Error('Index already exists with different options'), { name: 'MongoServerError', code: 85 })), false);
});
