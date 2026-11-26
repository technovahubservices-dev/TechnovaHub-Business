import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import GoogleConnection from '../models/GoogleConnection.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import { ConnectionResolutionError, resolveWorkspaceConnection } from '../services/googleConnectionResolver.js';

const user = '507f1f77bcf86cd799439011';
const workspace = '507f1f77bcf86cd799439012';
const a = { _id: '507f1f77bcf86cd799439013', workspace, credentials: { access: 'encrypted-a' }, connectedAt: new Date() };
const b = { _id: '507f1f77bcf86cd799439014', workspace, credentials: { access: 'encrypted-b' }, connectedAt: new Date() };

function chain(rows) { return { select: () => ({ lean: async () => rows }) }; }
function setup(t, rows, member = true) {
  const original = mongoose.connection.readyState;
  mongoose.connection.readyState = 1;
  t.mock.method(WorkspaceMembership, 'exists', async () => member);
  t.mock.method(GoogleConnection, 'find', (filter) => chain(rows.filter((row) => (!filter._id || String(row._id) === String(filter._id)) && (!filter.workspace || String(row.workspace) === String(filter.workspace)))));
  t.after(() => { mongoose.connection.readyState = original; });
}

test('workspace review connection resolver selects explicit connection A', async (t) => {
  setup(t, [a, b]);
  const resolved = await resolveWorkspaceConnection({ userId: user, workspaceId: workspace, connectionId: String(a._id) });
  assert.equal(resolved.connectionId, String(a._id));
});

test('workspace review connection resolver selects explicit connection B', async (t) => {
  setup(t, [a, b]);
  const resolved = await resolveWorkspaceConnection({ userId: user, workspaceId: workspace, connectionId: String(b._id) });
  assert.equal(resolved.connectionId, String(b._id));
});

test('ambiguous workspace connections are rejected without arbitrary selection', async (t) => {
  setup(t, [a, b]);
  await assert.rejects(() => resolveWorkspaceConnection({ userId: user, workspaceId: workspace }), (error) => error instanceof ConnectionResolutionError && error.code === 'connection_selection_required');
});

test('missing workspace connection is rejected', async (t) => {
  setup(t, []);
  await assert.rejects(() => resolveWorkspaceConnection({ userId: user, workspaceId: workspace }), (error) => error.code === 'connection_required');
});

test('inactive workspace membership is rejected', async (t) => {
  setup(t, [a], false);
  await assert.rejects(() => resolveWorkspaceConnection({ userId: user, workspaceId: workspace, connectionId: String(a._id) }), (error) => error.code === 'workspace_access_denied');
});

test('wrong workspace connection is rejected', async (t) => {
  setup(t, [{ ...a, workspace: '507f1f77bcf86cd799439099' }]);
  await assert.rejects(() => resolveWorkspaceConnection({ userId: user, workspaceId: workspace, connectionId: String(a._id) }), (error) => ['connection_not_found', 'connection_workspace_mismatch'].includes(error.code));
});

test('disconnected and reauthorization connections are rejected', async (t) => {
  setup(t, [{ ...a, disconnectPending: true }]);
  await assert.rejects(() => resolveWorkspaceConnection({ userId: user, workspaceId: workspace, connectionId: String(a._id) }), (error) => error.code === 'disconnect_pending');
});

test('credentials are never present in the safe resolver result contract', async (t) => {
  setup(t, [a]);
  const resolved = await resolveWorkspaceConnection({ userId: user, workspaceId: workspace, connectionId: String(a._id) });
  assert.equal(resolved.connectionId, String(a._id));
  assert.equal(resolved.connection.credentials, undefined, 'resolver output must not expose credentials');
});
