import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const packageJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const apiSource = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const workerSource = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
const queueSource = fs.readFileSync(new URL('../services/jobQueue.js', import.meta.url), 'utf8');
const deployment = fs.readFileSync(new URL('../DEPLOYMENT.md', import.meta.url), 'utf8');

test('Render entry points keep the API and BullMQ worker in separate processes', () => {
  assert.equal(packageJson.scripts.start, 'node --import ./scripts/processStreamPreload.js server.js');
  assert.equal(packageJson.scripts.worker, 'node --import ./scripts/processStreamPreload.js worker.js');
  assert.match(apiSource, /createServer\(app\)/);
  assert.doesNotMatch(apiSource, /new Worker\(|worker\.js|combinedRunner/);
  assert.match(workerSource, /new Worker\(queueName,/);
  assert.doesNotMatch(workerSource, /server\.js|createServer\(|app\.listen\(/);
});

test('the dedicated worker consumes the existing queue once at concurrency one', () => {
  assert.match(queueSource, /JOB_QUEUE_NAME\?\.trim\(\) \|\| 'technovahub-actions'/);
  assert.match(workerSource, /const queueName = jobQueueName\(\);/);
  assert.equal((workerSource.match(/new Worker\(/g) || []).length, 1);
  assert.match(workerSource, /\{ connection: redis, concurrency: 1 \}/);
  assert.match(workerSource, /job\.name === 'SEO_AUDIT'/);
});

test('deployment documentation keeps Chromium installation and browser settings on the worker', () => {
  assert.match(deployment, /## Web service[\s\S]*?Start command: `npm start`/);
  assert.match(deployment, /## Background worker service[\s\S]*?npm ci && npx playwright install --with-deps chromium && npm run verify:seo-browser/);
  assert.match(deployment, /## Background worker service[\s\S]*?Start command: `npm run worker`/);
  assert.match(deployment, /JOB_QUEUE_NAME=technovahub-actions/);
  assert.match(deployment, /SEO_BROWSER_ENABLED=true/);
  assert.match(deployment, /SEO_AUDIT_BROWSER_MEMORY_RESERVE_MB=256/);
  assert.match(deployment, /PLAYWRIGHT_BROWSERS_PATH=0/);
  assert.match(deployment, /Do not run `start:combined` for the production browser workload/);
});
