import assert from 'node:assert/strict'; import test from 'node:test'; import { localWallTimeToUtc } from '../services/postTimezone.js';
test('DST nonexistent and ambiguous local times fail closed',()=>{assert.throws(()=>localWallTimeToUtc('2027-03-14T02:30:00','America/New_York'),/Nonexistent/);assert.throws(()=>localWallTimeToUtc('2027-11-07T01:30:00','America/New_York'),/Ambiguous/);});
