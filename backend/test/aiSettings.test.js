import assert from 'node:assert/strict';
import test from 'node:test';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import { createAISettingsController } from '../controllers/aiSettingsController.js';

const workspace = '507f1f77bcf86cd799439201'; const user = '507f1f77bcf86cd799439202';
const req = (role = 'business_owner', body = {}) => ({ user: { _id: user }, workspace: { _id: workspace, role }, body });
const res = () => ({ statusCode: 200, status(n) { this.statusCode = n; return this; }, json(value) { this.value = value; return this; } });

test('AI review settings default safely and require explicit owner consent', async (t) => {
  t.mock.method(WorkspaceAISettings, 'findOneAndUpdate', () => ({ lean: async () => ({ workspace, reviewReplyMode: 'SUGGESTIONS_ONLY', automaticRepliesEnabled: false, consentStatus: 'NOT_GRANTED', eligibleRatings: [4, 5], excludedReviewConditions: ['negative'], replyTone: 'FRIENDLY', businessContext: '' }) }));
  const controller = createAISettingsController(); const output = res(); await controller.get(req(), output); assert.equal(output.value.settings.automaticRepliesEnabled, false);
  const denied = res(); await controller.update(req('business_owner', { reviewReplyMode: 'AUTOMATIC' }), denied); assert.equal(denied.statusCode, 400); assert.equal(denied.value.code, 'consent_required');
  const blocked = res(); await controller.update(req('business_owner', { reviewReplyMode: 'AUTOMATIC', consent: true }), blocked); assert.equal(blocked.statusCode, 409); assert.equal(blocked.value.code, 'publishing_disabled');
});

test('team members cannot change AI automation settings', async () => {
  const output = res(); await createAISettingsController().update(req('team_member', { reviewReplyMode: 'SUGGESTIONS_ONLY' }), output); assert.equal(output.statusCode, 403);
});
