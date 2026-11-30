# Render deployment

The existing application requires one web service, one background worker service, MongoDB, and Redis. The scheduler is registered by the worker through BullMQ; it is not a separate process.

## Web service

- Root directory: `backend`
- Runtime: Node
- Build command: `npm ci`
- Start command: `npm start`
- Health path: `/api/health`

## Background worker service

- Root directory: `backend`
- Runtime: Node
- Build command: `npm ci`
- Start command: `npm run worker`

The web and worker services must use the same `MONGODB_URI`, `REDIS_URL`, `JOB_QUEUE_NAME`, Google OAuth configuration, encryption key and Gemini configuration. They must point at the same Redis queue name.

## Temporary free-tier combined service

When a separate Render Background Worker is not available, the web service can temporarily use:

```text
npm run start:combined
```

This starts exactly one `server.js` process and one `worker.js` process under `scripts/combinedRunner.js`. The worker is the only process that registers the BullMQ scheduler, so no duplicate scheduler is introduced. If either child exits unexpectedly, the supervisor terminates the sibling and exits so Render can restart the service. SIGTERM/SIGINT are forwarded to both children, with a bounded shutdown timeout.

This is a temporary compromise for a free web instance: API traffic and background work share CPU and memory, worker restarts are coupled to API restarts, and queue latency may increase under load. Revert to a separate Background Worker by changing the web start command back to `npm start` and creating/updating the worker service with `npm run worker`.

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
GEMINI_MODEL=gemini-2.5-flash
```

Required by the web service:

```text
PORT                 # Render supplies this automatically
CLIENT_URL           # exact frontend origin, including https
FRONTEND_URL         # callback redirect destination used by OAuth flow
```

Keep these safety values disabled until external policy and infrastructure checks are complete:

```text
REVIEW_POLLING_ENABLED=false
REVIEW_POLLING_INTERVAL_MS=900000
AUTOMATIC_REVIEW_PUBLISHING_ENABLED=false
AUTOMATIC_REVIEW_PUBLISHING_SHADOW_MODE=false
GOOGLE_REVIEW_RETENTION_EXECUTION_ENABLED=false
```

`GOOGLE_REVIEW_RETENTION_DAYS` must remain unset until an approved policy duration exists.

## Redis

`REDIS_URL` is parsed by `backend/services/jobQueue.js`. It supports `redis://` and `rediss://`, including username/password and TLS. The worker fails startup when Redis is missing. Do not put tokens or credentials in job data; current jobs contain only workspace, connection, account/location, review, draft or operation identifiers.

## Deployment order

1. Provision MongoDB and Redis.
2. Configure identical shared environment values on the web and worker services.
3. Deploy the web service and verify `/api/health`.
4. Deploy the worker service and verify startup logs show no Redis/MongoDB failure.
5. Keep polling and automatic publishing disabled while validating.
6. Validate manual OAuth, review synchronization and manual replies.

## Controlled activation

Automatic replies require all three independent controls:

1. Workspace `reviewReplyMode=AUTOMATIC`.
2. Workspace owner consent with current consent metadata.
3. Server-side `AUTOMATIC_REVIEW_PUBLISHING_ENABLED=true`.

The server switch must never be enabled through the frontend or a queue payload. Enabling it permits the worker to call Google `updateReply` for reviews that pass every eligibility and connection/location check.

Before activation, obtain Google policy clarification for the shared multi-tenant project and complete Redis-backed multi-worker verification.

## Rollback

Set `AUTOMATIC_REVIEW_PUBLISHING_ENABLED=false`, then disable polling. Stop the worker after in-flight jobs are inspected. Do not delete operation records; `UNCERTAIN` operations require explicit reconciliation.
