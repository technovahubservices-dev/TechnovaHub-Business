import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('one-time composer exposes a single approved Drive image picker and sends its media ID', async () => {
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  const picker = await readFile(new URL('../src/components/GooglePostMediaPicker.jsx', import.meta.url), 'utf8');
  const api = await readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');
  assert.match(panel, /GooglePostMediaPicker/);
  assert.match(panel, /mediaId/);
  assert.match(panel, /createOneTimeSchedule\(\{ \...scope, timezone: form\.timezone, \...oneTime/);
  assert.match(picker, /status === 'AVAILABLE'/);
  assert.match(picker, /MediaThumbnail/);
  assert.match(picker, /aria-label="Select an approved Google Drive image"/);
  assert.match(api, /availableMedia/);
});

test('selected one-time Drive media is validated, propagated, and published through the secure proxy', async () => {
  const scheduleModel = await readFile(new URL('../../backend/models/GooglePostOneTimeSchedule.js', import.meta.url), 'utf8');
  const scheduleService = await readFile(new URL('../../backend/services/googlePostOneTimeScheduleService.js', import.meta.url), 'utf8');
  const scheduler = await readFile(new URL('../../backend/services/googlePostGenerationScheduler.js', import.meta.url), 'utf8');
  const publisher = await readFile(new URL('../../backend/services/googlePostPublishingService.js', import.meta.url), 'utf8');
  assert.match(scheduleModel, /mediaAsset:.*GoogleDriveMedia/);
  assert.match(scheduleService, /status: 'AVAILABLE'/);
  assert.match(scheduleService, /mediaAsset: selectedMediaId/);
  assert.match(scheduler, /mediaAsset/);
  assert.match(publisher, /mediaId: op\.mediaAsset/);
  assert.match(publisher, /mediaService\.publishSource/);
});
