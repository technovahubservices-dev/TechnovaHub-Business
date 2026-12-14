import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('monthly report admin panel loads scoped settings, locations and exposes safe delivery actions', () => {
  const source = fs.readFileSync(new URL('../src/components/MonthlyReportAdminPanel.jsx', import.meta.url), 'utf8');
  assert.match(source, /reportsApi\.settings/);
  assert.match(source, /catalogApi\.googleLocations/);
  assert.match(source, /reportsApi\.updateSettings/);
  assert.match(source, /reportsApi\.testEmail/);
  assert.match(source, /reportsApi\.send/);
  assert.match(source, /Generate and email report/);
  assert.match(source, /onSubmit=\{sendReport\}/);
  assert.match(source, /reportsApi\.retry/);
  assert.match(source, /deliveryStatus/);
  assert.match(source, /ALREADY_SENT/);
  assert.match(source, /messageId/);
  assert.match(source, /recipientEmail/);
  assert.match(source, /Asia\/Kolkata/);
});

test('monthly report API service exposes settings, delivery and export methods without credentials', () => {
  const source = fs.readFileSync(new URL('../src/services/api.js', import.meta.url), 'utf8');
  assert.match(source, /reportsApi =/);
  assert.match(source, /'\/reports\/settings'/);
  assert.match(source, /'\/reports\/send'/);
  assert.match(source, /test-email/);
  assert.doesNotMatch(source, /RESEND_API_KEY|Authorization.*Resend/);
});
