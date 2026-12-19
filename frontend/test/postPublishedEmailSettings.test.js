import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const settings = readFileSync(new URL('../src/pages/SettingsPage.jsx', import.meta.url), 'utf8');
const component = readFileSync(new URL('../src/components/EmailNotificationSettings.jsx', import.meta.url), 'utf8');
const api = readFileSync(new URL('../src/services/api.js', import.meta.url), 'utf8');

test('Settings renders the workspace-scoped email notification section for authorized administrators', () => {
  assert.match(settings, /EmailNotificationSettings/);
  assert.match(settings, /canManage=\{\['business_owner', 'administrator', 'admin'\]\.includes\(user\.role\)\}/);
  assert.match(component, /Notifications · Email notifications/);
  assert.match(component, /postPublishedEmailEnabled/);
  assert.match(component, /Monthly report scheduling and delivery remain configured separately/);
});

test('frontend reuses the monthly report recipient endpoint and does not hardcode an email address', () => {
  assert.match(api, /updatePostPublishedEmailSettings: async/);
  assert.match(api, /\/reports\/settings\/post-published-email/);
  assert.doesNotMatch(component, /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
});
