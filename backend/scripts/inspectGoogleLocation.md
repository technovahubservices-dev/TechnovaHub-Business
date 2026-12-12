# Read-only Google location diagnostic

`inspectGoogleLocation.js` verifies one linked workspace/connection/account/location and then uses the existing Business Information API `accounts.locations.list` client to find the exact location. It only performs read operations: the MongoDB queries are `findOne` projections and the Google call is `GET accounts.locations.list`. It never refreshes or writes OAuth credentials, writes MongoDB, enqueues jobs, or calls any Google write endpoint.

The operator must provide a valid owner session JWT for the target workspace. The script refuses a missing, expired, non-owner/non-member session, an unlinked/mismatched location, an unavailable connection, an undecryptable token, or an access token expiring within 30 seconds. Use the normal application flow to refresh a connection before running it; do not paste or print tokens in logs.

PowerShell (run from the backend directory):

```powershell
Set-Location D:\TechnovaHub-Business\backend
$env:GOOGLE_LOCATION_DIAGNOSTIC_SESSION = '<owner-session-jwt>'
node scripts\inspectGoogleLocation.js '<verified-24-hex-workspace-id>,6b10fba08c5956193c65300e,108760690640838635239,13626282369474468921'
```

The workspace value supplied with the diagnostic request (`6b10fb953956f5b5c5f5f5`) is 22 characters and cannot be a `Business._id` (the schema uses a 24-hex MongoDB ObjectId). The CLI intentionally rejects it as `invalid_target`; obtain and verify the complete workspace ID before running. A similarly named 24-character value in a test fixture is not substituted automatically.

The existing local environment must provide `MONGODB_URI`, `MONGODB_DB_NAME` (or a database name in the URI), `JWT_SECRET`, and `GOOGLE_TOKEN_ENCRYPTION_KEY`. Do not echo those variables or include them in shell history. The output contains only sanitized IDs, the provider business name/address, resource matching, verification-state availability, and response-shape diagnostics. `verificationStatus` is `null` when the directory response does not provide verification state; the script does not invent one.

