import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { getHealth } from '../controllers/healthController.js';
import { beginDatabaseInitialization, isDatabaseInitializationComplete, markDatabaseInitializationComplete, markDatabaseInitializationFailed } from '../config/db.js';

function response() {
  return { statusCode: 200, body: null, set() { return this; }, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
}

test('health remains degraded while MongoDB is connected but model initialization is incomplete', (t) => {
  const previousReadyState = mongoose.connection.readyState;
  const previousInitialization = isDatabaseInitializationComplete();
  t.after(() => {
    mongoose.connection.readyState = previousReadyState;
    if (previousInitialization) markDatabaseInitializationComplete();
    else markDatabaseInitializationFailed();
  });
  mongoose.connection.readyState = 1;
  beginDatabaseInitialization();
  const res = response();
  getHealth({}, res);
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, { status: 'degraded', server: 'up', database: 'connected', initialization: 'incomplete' });
  markDatabaseInitializationComplete();
  const ready = response();
  getHealth({}, ready);
  assert.equal(ready.statusCode, 200);
  assert.equal(ready.body.initialization, 'complete');
});
