import assert from 'node:assert/strict'; import test from 'node:test'; import { retryDelay } from '../services/googlePostRecoveryService.js';
test('retry backoff is bounded and jittered deterministically',()=>{assert.equal(retryDelay(0,5000,60000,0),4000);assert.equal(retryDelay(10,5000,60000,1),60000);});
