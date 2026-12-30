# Render deployment

The production application requires one web service, one dedicated background worker service, MongoDB, and Redis. The scheduler is registered by the worker through BullMQ; it is not a separate process. Do not run `start:combined` for the production browser workload: it couples API availability to Chromium memory usage.

## Google Posts staging limitations

Google Post automation settings currently store one selected Google connection/account/location per workspace. Do not assume that enabling a workspace enables every linked location; multi-location support requires a backward-compatible settings collection keyed by workspace, connection, account and location plus per-location UI and migration review.

Google Drive post-media rotation stores authenticated Drive file IDs and deletes files only after a provider-confirmed post. Reauthorizing Google is required for existing connections so they receive `https://www.googleapis.com/auth/drive.file`. Google Local Posts accepts a URL that Google can fetch; private Drive URLs cannot be passed directly. The API now exposes a signed, expiring proxy URL for each reserved image. Configure the public API origin and a separate proxy signing secret; the endpoint authenticates to Drive server-side and never makes files public.

## Web service

- Root directory: `backend`
- Runtime: Node
- Build command: `npm ci`
- Start command: `npm start`
- Health path: `/api/health`

`npm start` is the API-only entry point and starts `server.js`. It must not be
replaced with `npm run start:combined`. Set the shared database, Redis, queue,
authentication, Google OAuth and application configuration required by the API.
The API does not need Chromium to serve SEO audit requests: those requests
create the MongoDB audit and BullMQ job, and the worker performs the crawl.

## Background worker service

- Root directory: `backend`
- Runtime: Node
- Build command: `npm ci && npx playwright install --with-deps chromium && npm run verify:seo-browser`
- Start command: `npm run worker`

`npm run worker` is the worker-only entry point and starts `worker.js`; it does
not start Express or an HTTP server. It creates exactly one BullMQ `Worker` for
the shared queue with concurrency `1`, so only this service consumes SEO jobs
in the production deployment.

The web and worker services must use the same `MONGODB_URI`, `REDIS_URL`,
`JOB_QUEUE_NAME=technovahub-actions`, Google OAuth configuration, encryption
key and Gemini configuration. They must point at the same Redis database and
queue. The worker additionally requires:

```text
SEO_BROWSER_ENABLED=true
SEO_AUDIT_BROWSER_MEMORY_RESERVE_MB=256
PLAYWRIGHT_BROWSERS_PATH=0
```

Keep the existing SEO execution, lease and recovery settings on the worker:

```text
SEO_BROWSER_TIMEOUT_MS=20000
SEO_BROWSER_HYDRATION_TIMEOUT_MS=8000
SEO_AUDIT_EXECUTION_TIMEOUT_MS=180000
SEO_AUDIT_LEASE_MS=210000
SEO_AUDIT_MAX_EXECUTION_ATTEMPTS=3
SEO_AUDIT_RECOVERY_INTERVAL_MS=30000
```

`SEO_AUDIT_BROWSER_MEMORY_RESERVE_MB=256` is a safety floor, not a browser
disable switch. When the worker has sufficient memory, Chromium renders pages
and the audit records `renderStatus=RENDERED` (the existing rendered-DOM success
value; `CHECKED` remains the robots-check status) or the existing explicit failed
render state). If the worker approaches its cgroup limit, the existing guard
returns `renderStatus=UNAVAILABLE` with `category=browser_memory_pressure`
instead of risking an instance restart; this is never reported as successful
rendering.

Select a Background Worker memory tier with at least 1 GB RAM for reliable
rendered audits. A 512 MB worker may still invoke the guard or be exhausted by
Node plus Chromium during navigation; if the diagnostic logs show
`browser_memory_pressure` on a 512 MB tier, increase the worker to 1 GB or
larger. The API Web Service does not need this browser memory allocation.

## Temporary free-tier combined service

When a separate Render Background Worker is not available, the web service can temporarily use:

```text
npm run start:combined
```

For this combined service, use the browser-enabled build command above and set `PLAYWRIGHT_BROWSERS_PATH=0`; the worker child is the process that performs SEO rendering.

This starts exactly one `server.js` process and one `worker.js` process under `scripts/combinedRunner.js`. The worker is the only process that registers the BullMQ scheduler, so no duplicate scheduler is introduced. If either child exits unexpectedly, the supervisor terminates the sibling and exits so Render can restart the service. SIGTERM/SIGINT are forwarded to both children, with a bounded shutdown timeout.

This is a temporary fallback only: API traffic and background work share CPU
and memory, worker restarts are coupled to API restarts, and queue latency may
increase under load. If it is used during an emergency, restore the production
topology by changing the web start command to `npm start` and creating or
updating the worker service with `npm run worker` before enabling rendered SEO
audits.

## Required environment variables

Required by the web service and worker:

```text
MONGODB_URI
JWT_SECRET
JWT_EXPIRES_IN
REDIS_URL
JOB_QUEUE_NAME=technovahub-actions
GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET
GOOGLE_REDIRECT_URI=https://<api-host>/api/google/callback
GOOGLE_TOKEN_ENCRYPTION_KEY
GEMINI_API_KEY
GEMINI_MODEL=gemini-3.5-flash-lite
OPENAI_API_KEY                 # Optional; enables generated promotional PNGs
OPENAI_IMAGE_MODEL=gpt-image-2.6-flare
OPENAI_IMAGE_QUALITY=low
OPENAI_IMAGE_SIZE=1024x1024
OPENAI_IMAGE_FORMAT=jpeg
AI_GENERATION_TIMEOUT_MS=120000
AI_GENERATION_RETRY_LIMIT=2
AI_MAX_TEXT_GENERATIONS_PER_DAY=100
AI_MAX_IMAGE_GENERATIONS_PER_DAY=25
# Direct Posts composer uploads use the connected Google Drive account. The API
# origin must be public HTTPS so Google can fetch the signed media proxy URL.
PUBLIC_API_URL=https://<api-host>
GOOGLE_POST_MEDIA_PROXY_SECRET=<random-32-byte-secret>
# Signed URLs must outlive the longest allowed scheduled post. Defaults to one
# year and is bounded between 300 and 31536000 seconds.
MEDIA_URL_TTL_SECONDS=31536000
# Optional Google Posts generation poll interval; defaults to 60000 and is
# clamped to a minimum of 30000 milliseconds.
GOOGLE_POST_SCHEDULER_INTERVAL_MS=60000
GOOGLE_POST_WEEKLY_MANUAL_TEST_OVERRIDE=false
```

OpenAI and Gemini keys are read only by the backend and worker. They are never
sent to frontend code or stored in job payloads. If `OPENAI_API_KEY` is absent,
the existing text-only generation workflow remains available. When it is set,
each generated image is validated as a PNG, transferred into the workspace's
private Drive media library as `PENDING_REVIEW`, and must be approved before it
can be reserved for a Google Post. Daily limits are workspace-scoped and use a
MongoDB usage counter; generation slot and media-generation keys make worker
retries idempotent.

Required by the web service:

```text
PORT                 # Render supplies this automatically
CLIENT_URL           # exact frontend origin, including https
FRONTEND_URL         # callback redirect destination used by OAuth flow
```

Keep publishing, shadow mode, and retention execution disabled. Preserve the current review polling interval during verification:

```text
REVIEW_POLLING_ENABLED=true
REVIEW_POLLING_INTERVAL_MS=<current production value during verification>
AUTOMATIC_REVIEW_PUBLISHING_ENABLED=false
AUTOMATIC_REVIEW_PUBLISHING_SHADOW_MODE=false
# Leave the single-review fence unset in normal operation. For a controlled
# test, set all three values to one eligible review and a short UTC expiry.
# AUTOMATIC_REVIEW_PUBLISH_SINGLE_WORKSPACE_ID=
# AUTOMATIC_REVIEW_PUBLISH_SINGLE_REVIEW_ID=
# AUTOMATIC_REVIEW_PUBLISH_SINGLE_REVIEW_EXPIRES_AT=
GOOGLE_REVIEW_RETENTION_EXECUTION_ENABLED=false
```

`GOOGLE_REVIEW_RETENTION_DAYS` must remain unset until an approved policy duration exists.

## Redis

`REDIS_URL` supports `redis://` and `rediss://`, including username/password, TLS, and an optional numeric database path. Use the same Redis instance and database for both processes. The worker fails startup when it cannot connect. Job payloads carry identifiers only. A Redis lease and cooldown coordinate Gemini calls across review workers using the same credential.

## SEO audit providers and browser rendering

SEO audits are safe HTTP measurements by default. Set `SEO_BROWSER_ENABLED=true`, `PLAYWRIGHT_BROWSERS_PATH=0`, and install the Playwright package plus its Chromium runtime in the worker image to audit the final rendered DOM of JavaScript applications. The worker build must run `npm ci && npx playwright install --with-deps chromium && npm run verify:seo-browser`; the verification launches Chromium without navigating to a website and fails the build if the executable or Linux dependencies are unavailable. `SEO_BROWSER_HYDRATION_TIMEOUT_MS` controls the bounded wait for a usable application DOM (default 8 seconds, capped at 15 seconds). If Playwright is absent, audits remain valid but store `renderStatus=UNAVAILABLE` and do not treat initial HTML as rendered content. Keep the browser worker isolated from internal networks; the renderer re-validates every navigation URL against the public same-host boundary.

SEO worker executions have a bounded lifecycle. `SEO_AUDIT_EXECUTION_TIMEOUT_MS` defaults to 180 seconds, `SEO_AUDIT_LEASE_MS` defaults to at least 30 seconds longer, `SEO_AUDIT_MAX_EXECUTION_ATTEMPTS` defaults to 3, and `SEO_AUDIT_RECOVERY_INTERVAL_MS` defaults to 30 seconds. The worker renews a MongoDB lease while crawling, fences progress and terminal writes by lease ID, and safely requeues or fails stale `RUNNING` audits. A stale audit is never marked completed by recovery. Rendered audits reserve 256 MB of cgroup memory on the dedicated worker in the production configuration (`SEO_AUDIT_BROWSER_MEMORY_RESERVE_MB`) and report rendered DOM as unavailable when the worker is near its memory limit; with a sufficiently sized worker this guard remains inactive during normal audits.

For the reviewed backend image, install the browser during image build with `npx playwright install --with-deps chromium` (or the Windows/Linux equivalent supported by the image). Do not download browsers at request time.

`SEO_PAGESPEED_ENABLED` defaults to `false`. Set it to `true` and provide `PAGESPEED_API_KEY` only when measured PageSpeed Insights metrics are required. The audit stores the provider status, strategy and measurement timestamp. Missing keys, quota failures and provider errors remain unavailable and are never converted into scores or zeros. Google Search Console, backlink and verified ranking data are not enabled by the existing Business Profile OAuth scope and are not fabricated by the SEO module.

The previous queue configuration ignored the URL's database path. If the current URL specifies a nonzero database, verify where `technovahub-actions` is stored before deployment and point both new processes to that same database so existing jobs remain visible.

## Deployment order

1. On Render, set the Web Service start command to `npm start`, with root directory `backend` and build command `npm ci`. Create or update a separate Background Worker with root directory `backend`, build command `npm ci && npx playwright install --with-deps chromium && npm run verify:seo-browser`, and start command `npm run worker`.
2. Set the same `MONGODB_URI`, `REDIS_URL`, `JOB_QUEUE_NAME=technovahub-actions`, `GEMINI_API_KEY`, and `GEMINI_MODEL=gemini-3.5-flash-lite` on the API and worker. Retain the existing Google OAuth variables and connections. Keep `AUTOMATIC_REVIEW_PUBLISHING_ENABLED=false` and `AUTOMATIC_REVIEW_PUBLISHING_SHADOW_MODE=false` until the publishing tests pass.
3. For a controlled production exercise, use a dedicated workspace, Google account, and location. Set all three single-review fence variables to the exact operation review ID, workspace ID, and a short future UTC timestamp before setting the global flag to `true`. The worker must be redeployed with the same queue and database settings.
4. Verify the operation reaches `PUBLISHED`, then immediately set the global flag back to `false`. Keep the existing GMBOT workspace in Suggestions only unless it has separately recorded owner consent.
5. Deploy the worker from the reviewed revision before the API and frontend. Confirm the worker logs show `BullMQ worker ready`, queue `technovahub-actions`, `concurrency: 1`, Chromium verification success and `geminiKeyConfigured: true`. Confirm the API answers `GET /api/health`. Deploy the matching frontend build with its existing API origin.
6. Run one authorized SEO audit and confirm the worker logs show browser verification, `SEO browser started`, per-page render cleanup, and `renderStatus=RENDERED` in the persisted audit. If `browser_memory_pressure` appears, increase the worker memory tier; do not remove the guard or treat the result as rendered.
7. In Settings confirm **Suggestions only**, **Automatic Review Sync**, and **AI Reply Generation** for the workspace. In Reviews, select the linked location and choose **Generate missing AI drafts**. Confirm the API returns a job ID with HTTP 202 and the dashboard progresses from queued to processing to its retained result. If Gemini rate-limits a request, confirm **Waiting for Gemini cooldown** and let the worker resume at the displayed time.
8. Confirm eligible text and rating-only reviews have one draft ready for approval per review, and previously approved, published, or independently replied reviews keep their existing replies. Run **Sync reviews** again and observe an automatic suggestion for a newly eligible or recoverable review, even if the review was already stored.
9. After production verification succeeds, set `REVIEW_POLLING_INTERVAL_MS=900000` on the worker and restart it. Confirm the scheduler log registers `intervalMs: 900000` and a scheduled sync completes. Keep the environment value consistent across the two separate services.

## Isolated verification

Run Redis and MongoDB locally, bound to loopback. Set `REVIEW_AUTOMATION_TEST_REDIS_URL` and `REVIEW_AUTOMATION_TEST_MONGODB_URI` to those instances before running `node --test test/reviewAutomation.integration.test.js` from `backend`. The test uses a randomized queue and database with synthetic reviews and Gemini responses. It exercises authenticated enqueueing, worker consumption, quota delay, draft writes, failed-job retry, and synchronization recovery.

## Rollback

Keep automatic publishing disabled. If a rollback is needed, stop the worker after checking active suggestion jobs and preserve Redis and MongoDB so delayed jobs and drafts remain available.

## Monthly report email configuration

Set these server-side variables on the worker and on the API service when administrators will use the report settings and test-email endpoints:

```text
RESEND_API_KEY
RESEND_FROM_EMAIL
RESEND_FROM_NAME=GMBOT
MONTHLY_REPORT_INTERVAL_MS=3600000
```

The Resend sender or domain must be verified before enabling monthly reports. A
missing recipient is recorded as `SKIPPED`; it is never replaced with the login
email. Monthly report jobs use the existing BullMQ queue and deterministic
workspace/location/month identities. A separate Render worker is recommended;
`start:combined` remains the existing temporary fallback and couples API and
worker restarts.

## Monthly report ClientReport index migration

Location-specific reports require the unique MongoDB index
`{ workspace: 1, month: 1, locationId: 1 }`. The migration preserves legacy
records, checks for duplicate workspace/month/location identities, creates the
replacement index before removing the legacy `{ workspace: 1, month: 1 }`
index, and is dry-run by default. From `backend/`, inspect first with:

```text
npm run migrate:client-report-indexes
```

Review the reported conflicts and index state. Only an explicitly approved
operator may execute the write migration with `--confirm`:

```text
npm run migrate:client-report-indexes -- --confirm
```

Run this once against the intended database after a backup and verify both the
new unique index and preserved report documents. Do not run `--confirm` during
application startup or as part of every deploy.

## Instagram Unified Login

Instagram automation uses Meta's API setup with Unified Login only. It does not
use the legacy `instagram.com/oauth/authorize` flow. Configure the Meta app's
Facebook Login for Business redirect URI as:

```text
https://<api-host>/api/instagram/oauth/callback
```

Set these variables on both the Web Service and Background Worker. Keep the
values server-side; do not put the App Secret or access token in the frontend.

```text
META_APP_ID=<Meta app ID>
META_APP_SECRET=<Meta app secret>
META_GRAPH_API_VERSION=<version currently supported by the Meta app>
META_INSTAGRAM_ENABLED=true
META_INSTAGRAM_CONFIG_ID=<Facebook Login for Business configuration ID>
META_INSTAGRAM_REDIRECT_URI=https://<api-host>/api/instagram/oauth/callback
META_TOKEN_ENCRYPTION_KEY=<base64-encoded random 32-byte key>
```

`META_TOKEN_ENCRYPTION_KEY` is preferred. If it is omitted, the existing
`GOOGLE_TOKEN_ENCRYPTION_KEY` is used as a compatibility fallback. The optional
`META_INSTAGRAM_ACCESS_TOKEN` is never used for customer connections; it is
usable only when `META_INSTAGRAM_USE_STATIC_TOKEN=true` outside production.

Unified Login discovers accounts through Meta's
`/me/assigned_instagram_accounts` endpoint and calls the versioned
`graph.facebook.com` host. The selected Unified Login configuration must include
the Instagram account asset and its account-discovery and image-publishing
permissions. Permission names are controlled by that Meta configuration; do not
copy the separate Instagram Login permission set into this Facebook Login for
Business/Unified Login flow. The account owner must grant access to an eligible
Instagram Professional account.

Instagram image uploads use the existing Google Drive-backed `MediaAsset` path.
The Drive file remains private. The public URL is an expiring application proxy
that downloads the file from Drive server-side, so Meta never receives Google
credentials and no Drive sharing permission is required. Configure the existing
Drive proxy origin and signing secret:

```text
PUBLIC_API_URL=https://<api-host>
GOOGLE_POST_MEDIA_PROXY_SECRET=<random secret of at least 32 characters>
MEDIA_URL_TTL_SECONDS=31536000
```

Users must select an explicitly connected Google Drive connection in the
Instagram composer. That connection must belong to the active workspace and
retain the `https://www.googleapis.com/auth/drive.file` scope. Google Business
Profile location links are not required for Instagram media.

Set `PUBLIC_API_URL`, `GOOGLE_POST_MEDIA_PROXY_SECRET` and
`MEDIA_URL_TTL_SECONDS` to the same values on both the Web Service and
Background Worker. The Web Service exposes the unauthenticated signed proxy
route; the worker signs fresh URLs and uses the shared Google credentials to
verify and publish the image.

`MEDIA_STORAGE_DIR` and `MEDIA_PUBLIC_BASE_URL` are not used by the Instagram
upload path. Do not configure an ephemeral local fallback for Instagram in
production.

The Instagram worker uses the existing `technovahub-actions` queue and the same
worker process as Google, review, report and SEO jobs. No second queue or worker
is created. Publication jobs are atomically claimed, fenced by a lease, retried
by BullMQ, and recovered if a worker stops while a publication is processing.

### Manual weekly generation test override

Keep `GOOGLE_POST_WEEKLY_MANUAL_TEST_OVERRIDE=false` by default. For one controlled
administrator test per selected workspace/Google target, set it to `true` on the
API service and restart that service.
With an authenticated workspace administrator session, POST to
`/api/google-post-generation/generate-weekly-test` with the selected
`connectionId`, `accountId`, and `locationId` in the request body. The endpoint
creates a uniquely keyed `DRAFT` with `PENDING` approval and never creates a
publication operation. Review the draft in the Posts dashboard, then manually
approve and schedule it if desired. Set the variable back to `false` and restart
the API service after testing.

Manual test provider claims are stored in `GooglePostManualTestGeneration` and
do not overwrite the normal `GooglePostWeeklyGeneration` record for the ISO
week. The deterministic test key rejects subsequent requests for that target,
preventing additional provider calls, charges or duplicate draft/media records.
