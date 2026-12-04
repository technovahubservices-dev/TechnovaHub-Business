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
  const publisher = fs.readFileSync(new URL('../services/googlePostPublishingService.js', import.meta.url), 'utf8');
  assert.match(source, /executeGooglePostPublicationJob\(\{ job, connectionService: googleConnection \}\)/);
  assert.match(source, /executeGooglePostPublicationJob\(\{ job, action, connectionService: googleConnection \}\)/);
  assert.match(publisher, /job\.data\.operationVersion/);
  assert.match(publisher, /Number\(operation\.version\) !== expectedVersion/);
  assert.match(publisher, /publish\(\{ operationId, workspaceId, expectedVersion, connectionService \}\)/);
});
