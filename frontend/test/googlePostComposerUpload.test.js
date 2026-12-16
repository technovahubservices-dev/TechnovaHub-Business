import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('Google Post composer uploads local images and uses the returned public URL', () => {
  const source = fs.readFileSync(new URL('../src/components/GooglePostComposer.jsx', import.meta.url), 'utf8');
  assert.match(source, /mediaApi\.upload\(file/);
  assert.match(source, /current\.media, uploadedMedia\.url/);
  assert.match(source, /Uploading image/);
  assert.match(source, /Wait for the image upload to finish/);
  assert.doesNotMatch(source, /readAsDataURL/);
  assert.match(source, /connectionId: selectedConnectionId/);
  assert.match(source, /accountId: target\.account\.id/);
  assert.match(source, /locationId: target\.location\.id/);
});

test('Google Post composer supports safe image replacement and removal', () => {
  const source = fs.readFileSync(new URL('../src/components/GooglePostComposer.jsx', import.meta.url), 'utf8');
  assert.match(source, /removeSelectedImage/);
  assert.match(source, /uploadedImageUrl/);
  assert.match(source, /filter\(\(value\) => value\.trim\(\) !== previousUploadedUrl\)/);
  assert.match(source, /URL\.revokeObjectURL/);
  assert.match(source, /uploadSequence/);
  assert.match(source, /mediaApi\.upload/);
});

test('Google Post composer separates immediate publishing from queued scheduling and keeps preview content scoped', () => {
  const source = fs.readFileSync(new URL('../src/components/GooglePostComposer.jsx', import.meta.url), 'utf8');
  assert.match(source, /Schedule for publishing/);
  assert.match(source, /googlePostAutomationApi\.createDraft/);
  assert.match(source, /googlePostAutomationApi\.approveDraft/);
  assert.match(source, /googlePostAutomationApi\.schedule/);
  assert.match(source, /googlePostAutomationApi\.settings/);
  assert.match(source, /const accountId = googleId\(target\.account\)/);
  assert.match(source, /const locationId = googleId\(target\.location\)/);
  assert.match(source, /accountId, locationId, title/);
  assert.match(source, /callToAction: form\.action/);
  assert.match(source, /event: \{ title: form\.eventTitle/);
  assert.match(source, /offer: \{ couponCode: form\.couponCode/);
  assert.match(source, /future date\. Use/);
  assert.match(source, /form\.content \|\| 'The post description will appear here\.'/);
  assert.match(source, /uploadedImageUrl \|\| form\.image/);
});
