import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { once } from 'node:events';
import mongoose from 'mongoose';
import { signAccessToken } from '../config/jwt.js';
import { createReviewReplyDiagnosticController } from '../controllers/reviewReplyDiagnosticController.js';
import createReviewReplyDiagnosticRoutes from '../routes/reviewReplyDiagnosticRoutes.js';
import User from '../models/User.js';
import Business from '../models/Business.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';

const workspace = '6b08339d82323a1511891929';
const draft = '6b0d232280dae0093a6bb1af';
const review = 'AbFvOqlE8fTnTL51wrBBvJpdQUkqZXCz-K20jX5Xi1mS563iwSzUdjRgmNQt7GQqjJhn632vPW0upA';

test('diagnostic controller is strictly scoped and returns safe state fields', async () => {
  const calls = [];
  const makeQuery = (value) => ({ select(fields) { calls.push({ fields }); return this; }, sort() { return this; }, lean: async () => value });
  const originalDraft = (await import('../models/ReviewReplyDraft.js')).default;
  const originalOperations = (await import('../models/AutomaticReviewPublishingOperation.js')).default;
  const originalProcessing = (await import('../models/AutomaticReviewReplyProcessing.js')).default;
  const saved = [originalDraft.findOne, originalOperations.find, originalProcessing.find];
  originalDraft.findOne = (filter) => { assert.deepEqual(filter, { _id: draft, workspace, reviewId: review }); return makeQuery({ _id: draft, workspace, accountId: 'account', locationId: 'location', reviewId: review, status: 'APPROVED' }); };
  originalOperations.find = (filter) => { assert.deepEqual(filter, { workspace, reviewId: review, draft, accountId: 'account', locationId: 'location' }); return makeQuery([]); };
  originalProcessing.find = (filter) => { assert.deepEqual(filter, { workspace, accountId: 'account', locationId: 'location', reviewId: review }); return makeQuery([]); };
  try {
    let body;
    const result = await createReviewReplyDiagnosticController().automaticState({ workspace: { role: 'business_owner', _id: workspace } }, { status: () => ({ json: (value) => { body = value; } }), json: (value) => { body = value; } });
    assert.equal(result, undefined);
    assert.equal(body.workspaceId, workspace);
    assert.equal(body.reviewId, review);
    assert.equal(body.draft.status, 'APPROVED');
    assert.equal(body.operations.length, 0);
    assert.equal(body.processingHistory.length, 0);
    assert.ok(calls.every(({ fields }) => !Object.hasOwn(fields, 'reservationToken')));
  } finally {
    [originalDraft.findOne, originalOperations.find, originalProcessing.find] = saved;
  }
});

test('diagnostic controller rejects another workspace before querying models', async () => {
  let queried = false;
  const response = { status(code) { return { json(body) { assert.equal(code, 403); assert.equal(body.error, 'Workspace owner access is required.'); } }; } };
  const result = await createReviewReplyDiagnosticController().automaticState({ workspace: { role: 'business_owner', workspace: { _id: '507f1f77bcf86cd799439011' } } }, response);
  assert.equal(result, undefined);
  assert.equal(queried, false);
});

test('diagnostic route enforces JWT, owner membership and remains read-only', async (t) => {
  const owner = new mongoose.Types.ObjectId('507f1f77bcf86cd799439101');
  const member = new mongoose.Types.ObjectId('507f1f77bcf86cd799439102');
  const inactive = new mongoose.Types.ObjectId('507f1f77bcf86cd799439104');
  const otherWorkspace = new mongoose.Types.ObjectId('507f1f77bcf86cd799439103');
  const jwtConfig = { secret: 'x'.repeat(32), expiresIn: 300 };
  let ownerWorkspace = workspace;
  const chain = (value) => ({ select() { return this; }, sort() { return this; }, lean: async () => value });
  t.mock.method(User, 'findOne', (filter) => chain(String(filter._id) === String(owner)
    ? { _id: owner, isActive: true, activeWorkspace: ownerWorkspace }
    : String(filter._id) === String(member) ? { _id: member, isActive: true, activeWorkspace: workspace }
      : String(filter._id) === String(inactive) ? { _id: inactive, isActive: true, activeWorkspace: workspace } : null));
  t.mock.method(Business, 'findById', (id) => chain(String(id) === workspace ? { _id: workspace, owner } : null));
  t.mock.method(WorkspaceMembership, 'findOne', (filter) => chain(filter.status === 'active' && String(filter.workspace) === workspace && String(filter.user) === String(member) ? { role: 'member' } : null));
  t.mock.method(ReviewReplyDraft, 'findOne', (filter) => { assert.deepEqual(filter, { _id: draft, workspace, reviewId: review }); return chain({ _id: draft, workspace, accountId: 'account', locationId: 'location', reviewId: review, status: 'APPROVED' }); });
  t.mock.method(AutomaticReviewPublishingOperation, 'find', (filter) => { assert.deepEqual(filter, { workspace, reviewId: review, draft, accountId: 'account', locationId: 'location' }); return chain([]); });
  t.mock.method(AutomaticReviewReplyProcessing, 'find', (filter) => { assert.deepEqual(filter, { workspace, accountId: 'account', locationId: 'location', reviewId: review }); return chain([]); });
  for (const model of [ReviewReplyDraft, AutomaticReviewPublishingOperation, AutomaticReviewReplyProcessing]) {
    for (const method of ['create', 'updateOne', 'findOneAndUpdate', 'deleteOne', 'deleteMany']) t.mock.method(model, method, () => { throw new Error(`unexpected write: ${method}`); });
  }
  const app = express();
  app.use('/api/review-reply-diagnostics', createReviewReplyDiagnosticRoutes(jwtConfig));
  app.get('/api/review-replies/:id', (_req, res) => res.status(200).json({ route: 'existing' }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (token, path = '/api/review-reply-diagnostics/automatic-state?workspaceId=wrong&draft=wrong&review=wrong') => fetch(`${base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  assert.equal((await request()).status, 401);
  assert.equal((await request('invalid')).status, 401);
  assert.equal((await request(signAccessToken(member, jwtConfig))).status, 403);
  assert.equal((await request(signAccessToken(inactive, jwtConfig))).status, 404);
  const allowed = await request(signAccessToken(owner, jwtConfig));
  assert.equal(allowed.status, 200);
  const body = await allowed.json();
  assert.equal(body.workspaceId, workspace);
  assert.equal(body.draft._id, draft);
  assert.equal(body.reviewId, review);
  ownerWorkspace = otherWorkspace;
  assert.equal((await request(signAccessToken(owner, jwtConfig))).status, 404);
  ownerWorkspace = workspace;
  const existing = await request(signAccessToken(owner, jwtConfig), '/api/review-replies/example');
  assert.equal(existing.status, 200);
  assert.equal((await existing.json()).route, 'existing');
  assert.equal(String(otherWorkspace).length, 24);
});
