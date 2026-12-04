import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { publishGooglePostOperation } from '../services/googlePostPublishingService.js';

test('publication requires a positive integer expectedVersion before database access', async () => {
  const base = { operationId: '507f1f77bcf86cd799439011', workspaceId: '507f1f77bcf86cd799439012', connectionService: {} };
  assert.deepEqual(await publishGooglePostOperation(base), { status: 'BLOCKED', reasonCode: 'invalid_operation_version' });
  assert.deepEqual(await publishGooglePostOperation({ ...base, expectedVersion: 0 }), { status: 'BLOCKED', reasonCode: 'invalid_operation_version' });
  assert.deepEqual(await publishGooglePostOperation({ ...base, expectedVersion: 1.5 }), { status: 'BLOCKED', reasonCode: 'invalid_operation_version' });
});

test('scheduled worker forwards and checks the operation version', () => {
  const source = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  assert.match(source, /job\.data\?\.operationVersion/);
  assert.match(source, /expectedVersion/);
  assert.match(source, /publishGooglePostOperation\(\{[^}]*expectedVersion/s);
});