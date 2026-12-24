import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpMediaController } from '../controllers/mcpMediaController.js';

const connectionQuery = (rows) => ({ select() { return this; }, lean: async () => rows });

test('MCP media upload resolves exactly one user/workspace Google connection and creates pending media', async () => {
  const calls = [];
  const controller = createMcpMediaController({
    connectionModel: { find: () => connectionQuery([{ _id: 'connection-a' }]) },
    mediaService: { uploadSingle: async (input) => { calls.push(input); return { media: { _id: 'media-a' }, reviewStatus: 'PENDING_REVIEW' }; } },
  });
  const req = { mcp: { user: { _id: 'user-a' }, workspaceId: 'workspace-a' }, file: { path: 'temporary-file' }, id: 'request-a' };
  const res = { status(value) { this.code = value; return this; }, json(value) { this.body = value; return this; } };
  const result = await controller.uploadSingle(req, res);
  assert.equal(result.code, 201);
  assert.equal(result.body.reviewStatus, 'PENDING_REVIEW');
  assert.equal(calls[0].connectionId, 'connection-a');
  assert.equal(calls[0].workspaceId, 'workspace-a');
  assert.equal(calls[0].userId, 'user-a');
});

test('MCP media upload rejects missing and ambiguous connections', async (t) => {
  for (const rows of [[], [{ _id: 'a' }, { _id: 'b' }]]) {
    await t.test(`${rows.length} connections`, async () => {
      const controller = createMcpMediaController({ connectionModel: { find: () => connectionQuery(rows) }, mediaService: { uploadSingle: async () => { throw new Error('must not upload'); } } });
      const req = { mcp: { user: { _id: 'user-a' }, workspaceId: 'workspace-a' }, file: { path: undefined } };
      const res = { status(value) { this.code = value; return this; }, json(value) { this.body = value; return this; } };
      await controller.uploadSingle(req, res);
      assert.equal(res.code, 409);
      assert.match(res.body.code, /drive_connection_(missing|ambiguous)/);
    });
  }
});
