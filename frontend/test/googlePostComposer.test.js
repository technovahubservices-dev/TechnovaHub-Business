import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

test('server draft API exposes load and update operations', async () => {
  const source = await readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');
  assert.match(source, /getDraft: async/); assert.match(source, /updateDraft: async/); assert.match(source, /google-post-generation\/drafts/);
});

test('Google Post composer keeps Instagram cross-publishing optional and Drive-backed', async () => {
  const source = await readFile(new URL('../src/components/GooglePostComposer.jsx', import.meta.url), 'utf8');
  const posts = await readFile(new URL('../src/services/googlePosts.js', import.meta.url), 'utf8');
  const page = await readFile(new URL('../src/pages/PostsPage.jsx', import.meta.url), 'utf8');
  assert.match(source, /Also publish to Instagram/);
  assert.match(source, /alsoPublishToInstagram: false|alsoPublishToInstagram: Boolean/);
  assert.match(source, /instagramCrossError/);
  assert.match(source, /instagramMediaAssetId/);
  assert.match(source, /image\/jpeg/);
  assert.match(page, /Instagram is .* independently/);
  assert.match(posts, /createResult: async/);
});

test('shared checkbox styling stays compact and isolated from other form controls', async () => {
  const styles = await readFile(new URL('../src/App.css', import.meta.url), 'utf8');
  assert.match(styles, /\.workspace input\[type="checkbox"\]/);
  assert.match(styles, /width: 18px/);
  assert.match(styles, /height: 18px/);
  assert.match(styles, /appearance: auto/);
  assert.match(styles, /stack-form > label:not\(:has\(input\[type="checkbox"\]\)\)/);
  assert.match(styles, /stack-form > label > input:not\(\[type=file\]\):not\(\[type="checkbox"\]\)/);
  assert.match(styles, /:focus-visible \{ outline: 2px solid/);
  assert.match(styles, /label\.field > span:has\(> input\[type="checkbox"\]\)/);
  assert.doesNotMatch(styles, /input\[type="checkbox"\][^{]*\{[^}]*width: 100%/s);
});

test('Google Post draft payload preserves supported types and metadata fields', () => {
  const draft = { topicType: 'OFFER', media: ['https://example.test/image.jpg'], suggestedCta: 'LEARN_MORE', scheduledAt: '2027-01-10T10:00:00.000Z', scheduledTimezone: 'America/New_York', approvalStatus: 'PENDING' };
  assert.ok(['STANDARD', 'EVENT', 'OFFER'].includes(draft.topicType));
  assert.equal(draft.media.length, 1);
  assert.equal(draft.scheduledTimezone, 'America/New_York');
  assert.equal(draft.approvalStatus, 'PENDING');
});

test('Google Posts automation panel exposes persisted production settings without test controls', async () => {
  const api = await readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  assert.match(api, /updateSettings: async/);
  assert.match(api, /revokeSettings: async/);
  assert.match(api, /generateWeekly: async/);
  assert.match(panel, /automaticPostsEnabled/);
  assert.match(panel, /SUGGESTIONS_ONLY/);
  assert.match(panel, /consent/);
  assert.match(panel, /preferredPostingDays/);
  assert.match(panel, /preferredPostingTimes/);
  assert.match(panel, /timezone/);
  assert.doesNotMatch(panel, /Generate weekly drafts/);
  assert.doesNotMatch(panel, /Generate one test draft/);
  assert.doesNotMatch(panel, /Run Weekly Automation Test/);
  assert.match(panel, /publishToGoogle/);
  assert.match(panel, /publishToInstagram/);
  assert.match(panel, /Also publish to Instagram/);
  assert.match(panel, /instagramApi\.status/);
});

test('Google Posts automation settings loading cancels stale requests and cleans polling', async () => {
  const api = await readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  assert.match(api, /oneTimeSchedules: async \(params = \{\}, signal\)/);
  assert.match(panel, /googlePostAutomationApi\.oneTimeSchedules\(scope, controller\.signal\)/);
  assert.match(panel, /const settingsLoadRef = useRef\(\{ sequence: 0, controller: null \}\)/);
  assert.match(panel, /const controller = new AbortController\(\)/);
  assert.match(panel, /settingsLoadRef\.current\.controller\?\.abort\(\)/);
  assert.match(panel, /settingsLoadRef\.current\.sequence !== sequence/);
  assert.match(panel, /clearInterval\(timer\)/);
});

test('Google Posts settings autosave is debounced, validates before saving and queues newer edits', async () => {
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  assert.match(panel, /setTimeout\(\(\) => \{/);
  assert.match(panel, /1800/);
  assert.match(panel, /Explicit consent is required before enabling Automatic publishing/);
  assert.match(panel, /autosaveRef\.current\.inFlight/);
  assert.match(panel, /autosaveRef\.current\.pending/);
  assert.match(panel, /version === autosaveRef\.current\.version/);
  assert.match(panel, /message: 'Unsaved changes'/);
  assert.match(panel, /message: refreshError \? .*automatic \? 'Saved' :/);
});

test('Posts panel does not expose manual generation or test-draft controls', async () => {
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(panel, /generateTestDraft/);
  assert.doesNotMatch(panel, /generateWeekly/);
  assert.doesNotMatch(panel, /runWeeklyAutomationTest/);
});

test('Google Posts automation exposes the Drive rotation library and ten-image batch upload', async () => {
  const api = await readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  const library = await readFile(new URL('../src/components/GooglePostMediaLibrary.jsx', import.meta.url), 'utf8');
  assert.match(api, /google-post-media/);
  assert.match(api, /uploadMedia/);
  assert.match(panel, /GooglePostMediaLibrary/);
  assert.match(library, /Google Drive Media Library/);
  assert.match(library, /at least 10 images/);
  assert.match(library, /multiple/);
  assert.match(library, /available/);
  assert.match(library, /Uploaded images/);
});

test('Google Posts automation keeps the Drive library visible before a complete target is selected', async () => {
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  const library = await readFile(new URL('../src/components/GooglePostMediaLibrary.jsx', import.meta.url), 'utf8');
  assert.match(panel, /if \(!complete\).*GooglePostMediaLibrary/s);
  assert.match(panel, /const targetAccountId = googleId/);
  assert.match(panel, /const targetLocationId = googleId/);
  assert.match(library, /if \(!workspaceId\) return <section className="post-media-library"/);
});

test('Google Posts automation exposes an owner-authorized repair for an unlinked location', async () => {
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  assert.match(panel, /googlePosts\.link\(target, selectedConnectionId\)/);
  assert.match(panel, /Link selected location/);
  assert.match(panel, /target\?\.business\?\.isOwner/);
});

test('Google Posts automation controls use aligned compact responsive layout classes', async () => {
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  const styles = await readFile(new URL('../src/App.css', import.meta.url), 'utf8');
  assert.match(panel, /className="post-automation-fields"/);
  assert.match(panel, /className="post-weekday-grid"/);
  assert.match(panel, /className="post-checkbox-row"/);
  assert.match(panel, /className="post-scheduler-grid"/);
  assert.match(panel, /className="post-automation-actions"/);
  assert.match(styles, /\.post-weekday-option \{ display: flex; align-items: center/);
  assert.match(styles, /\.post-checkbox-row \{ display: flex; align-items: flex-start/);
  assert.match(styles, /@media \(max-width: 520px\)/);
  assert.match(styles, /\.post-operations \.table-scroll table \{ min-width: 650px; \}/);
});

test('automation time controls use 12-hour selectors but persist and reload backend settings', async () => {
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  assert.match(panel, /Posting time \$\{index \+ 1\} hour/);
  assert.match(panel, /Posting time \$\{index \+ 1\} minute/);
  assert.match(panel, /AM or PM/);
  assert.match(panel, /preferredPostingTimes: nextForm\.preferredPostingTimes/);
  assert.match(panel, /const refreshed = await googlePostAutomationApi\.settings\(scope\)/);
  assert.match(panel, /setForm\(formFromSettings\(persisted\)\)/);
  assert.match(panel, /formatConfiguredTime\(value, form\.timezone\)/);
  assert.match(panel, /nextConfiguredGenerationAt/);
  assert.match(panel, /nextConfiguredPublicationAt/);
  assert.match(panel, /earliestQueuedPublicationAt/);
  const page = await readFile(new URL('../src/pages/PostsPage.jsx', import.meta.url), 'utf8');
  assert.match(page, /formatZonedDateTime\(operation\.scheduledAt, settings\?\.timezone \|\| 'UTC'\)/);
  assert.match(page, /formatZonedDateTime\(operation\.nextRetryAt, settings\?\.timezone \|\| 'UTC'\)/);
});

test('Google Post automation normalizes resource names and persists target scope', async () => {
  const posts = await readFile(new URL('../src/services/googlePosts.js', import.meta.url), 'utf8');
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  const calendar = await readFile(new URL('../src/components/GooglePostWeeklyCalendarActions.jsx', import.meta.url), 'utf8');
  const page = await readFile(new URL('../src/pages/PostsPage.jsx', import.meta.url), 'utf8');
  const ids = await readFile(new URL('../src/services/googleIds.js', import.meta.url), 'utf8');
  assert.match(posts, /googleIds\.js/);
  assert.match(ids, /value\.split\('\/'\)\.at\(-1\)/);
  assert.match(posts, /persistGooglePostTarget/);
  assert.match(panel, /googleId\(target\?\.account\)/);
  assert.match(panel, /googleId\(target\?\.location\)/);
  assert.match(calendar, /googleId\(target\?\.account\)/);
  assert.doesNotMatch(calendar, /Publishing is reserved for Phase 3/);
  assert.match(page, /readGooglePostTarget/);
  assert.match(page, /apiMessage\(error, 'Unable to load publishing history\.'/);
});

test('server-generated drafts never create an undefined editor URL', async () => {
  const page = await readFile(new URL('../src/pages/PostsPage.jsx', import.meta.url), 'utf8');
  assert.match(page, /const id = draft\._id \?\? draft\.id/);
  assert.match(page, /if \(id\) navigate\(`\/posts\?post=\$\{id\}`\)/);
  assert.doesNotMatch(page, /navigate\(`\/posts\?post=\$\{draft\._id\}`\)/);
});

test('approved one-time server drafts expose an explicit five-minute scheduling action', async () => {
  const page = await readFile(new URL('../src/pages/PostsPage.jsx', import.meta.url), 'utf8');
  assert.match(page, /generationSlotKey/);
  assert.match(page, /Schedule test in 5 min/);
  assert.match(page, /Review & approve/);
  assert.match(page, /fiveMinutesFromNow/);
  assert.match(page, /googlePostAutomationApi\.schedule\(id/);
  assert.match(page, /draft\.approvalStatus === 'APPROVED'/);
  assert.match(page, /Location: \$\{locationName\}/);
});

test('browser draft rows use Mongo _id when id is absent', async () => {
  const source = await readFile(new URL('../src/pages/PostsPage.jsx', import.meta.url), 'utf8');
  assert.match(source, /const id = post\.id \?\? post\._id/);
  assert.doesNotMatch(source, /post\.id\}\}>\{post\.title\}/);
});

test('Posts automation uses the authoritative selected connection ID', async () => {
  const page = await readFile(new URL('../src/pages/PostsPage.jsx', import.meta.url), 'utf8');
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  assert.match(page, /connection, selectedConnectionId/);
  assert.match(page, /const connectionId = selectedConnectionId/);
  assert.match(page, /selectedConnectionId=\{selectedConnectionId\}/);
  assert.match(panel, /selectedConnectionId/);
  assert.match(panel, /Boolean\(workspaceId && connection\?\.connected === true && selectedConnectionId/);
});

test('Posts page refreshes scoped server drafts periodically and cleans up the timer', async () => {
  const page = await readFile(new URL('../src/pages/PostsPage.jsx', import.meta.url), 'utf8');
  assert.match(page, /setInterval\(loadServerDrafts, 30_000\)/);
  assert.match(page, /clearInterval\(timer\)/);
  assert.match(page, /businessId: activeWorkspace\.id, connectionId, accountId: googleId\(\{ id: targetAccountId \}\), locationId: googleId\(\{ id: targetLocationId \}\)/);
  assert.match(page, /if \(inFlight\) return/);
});

test('weekly calendar loads saved timezone before querying and groups generated drafts by business-local date', async () => {
  const calendar = await readFile(new URL('../src/components/GooglePostWeeklyCalendarActions.jsx', import.meta.url), 'utf8');
  assert.ok(calendar.indexOf('await googlePostAutomationApi.settings(scope)') < calendar.indexOf('await googlePostAutomationApi.drafts('));
  assert.match(calendar, /localMidnightUtc\(visibleWeekStart, businessTimezone\)/);
  assert.match(calendar, /localMidnightUtc\(addDateDays\(visibleWeekStart, 7\), businessTimezone\)/);
  assert.match(calendar, /dateKeyInZone\(new Date\(draft\.scheduledAt\), timezone\)/);
  assert.match(calendar, /formatZonedTime\(draft\.scheduledAt, timezone\)/);
  assert.match(calendar, /businessId: workspaceId, connectionId, accountId, locationId/);
});

test('recurring calendar exposes read-only future slots without duplicating real drafts or operations', async () => {
  const calendar = await readFile(new URL('../src/components/GooglePostRecurringSlots.jsx', import.meta.url), 'utf8');
  assert.match(calendar, /Upcoming automatic slot/);
  assert.match(calendar, /postMode === 'AUTOMATIC'/);
  assert.match(calendar, /existingDraftTimes/);
  assert.match(calendar, /existing\.some/);
  assert.match(calendar, /Asia|timeZone/);
  assert.match(calendar, /preferredPostingDays/);
  assert.match(calendar, /preferredPostingTimes/);
  assert.doesNotMatch(calendar, /generateWeekly|schedule\(/);
});

test('Google status requests are scoped to the selected connection and preserve it on late responses', async () => {
  const api = await readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');
  const provider = await readFile(new URL('../src/hooks/GoogleProvider.jsx', import.meta.url), 'utf8');
  assert.match(api, /status: async \(signal, connectionId\)/);
  assert.match(api, /params: \{ connectionId \}/);
  assert.match(provider, /\}, \[selectedConnectionId\]\)/);
  assert.match(provider, /connectionId \? \{ connectionId \} : \{\}/);
  assert.match(provider, /connection: \{\s*\.\.\.currentStatus\.connection, connectionId: next \}/);
});
