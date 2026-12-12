# Read-only Google Reviews API comparison

This standalone CLI sends exactly two first-page GET requests for one authorized affected location: one to the existing v4 Reviews API and one to the v1alpha Reviews API. It uses the same OAuth/Gaxios transport and request settings as the Reviews clients and examines the parsed response before application validation. It does not import the application, start workers, use the sync endpoint, refresh tokens, or write to MongoDB. An ambiguous empty object has `emptyObject: true` and `pageReviewCount: null`. It is never interpreted as a zero-review sync.

## Prerequisites

Use a trusted operator host. Supply these values to the process through an approved secret-injection mechanism. Keep them out of command arguments, shell history, and shared logs.

| Variable | Required value |
| --- | --- |
| `MONGODB_URI` | Existing MongoDB URI, supplied through the local PowerShell environment. Use a read-only database credential. The database name is read from the URI path, or from optional `MONGODB_DB_NAME` if the URI has no database path. |
| `MONGODB_DB_NAME` | Optional database name used only when `MONGODB_URI` does not contain one. |
| `GOOGLE_REVIEWS_DIAGNOSTIC_SESSION` | Current TechnovaHub access-session JWT for the owner of the affected workspace and linked Google connection. The existing `GOOGLE_REVIEWS_DIAGNOSTIC_AFFECTED_SESSION` name is accepted as a compatibility fallback. |
| `JWT_SECRET` | Existing application JWT verification secret. |
| `GOOGLE_TOKEN_ENCRYPTION_KEY` | Existing base64 application key used to encrypt the stored Google credentials. |

The tool verifies the supplied owner session, active membership, and the exact linked workspace, connection, account, and location. It reads only the encrypted access token and its expiry from the selected connection. No refresh token is projected or used. If a token is expired or within 30 seconds of expiry, the CLI stops before any Google request. Run again when the existing application has a fresh access token through its normal OAuth lifecycle.

## Run manually

From `backend`, pass one comma-separated target in the order `workspace,connectionId,accountId,locationId`. The connection ID is the existing linked connection for the affected location.

```powershell
node scripts/compareGoogleReviews.js '6b10fb953956f5b5c5a5f5f5,6b10fba08c5956193c65300e,108760690640838635239,13626282369474468921'
```

For each version the JSON shows HTTP status, content type, parsed response type, explicit empty indicators, recognized top-level and nested keys, counts of unknown keys, first-page review count, provider-declared total, cursor presence, elapsed time, and available allowlisted Google request or trace IDs. Cursor values, response contents, and credentials are excluded. Local authorization or setup failures produce a safe error code and a nonzero exit. Provider failures appear in the comparison so both results can still be inspected.

If v4 returns `{}` and v1alpha returns reviews for the same location, the result isolates the difference to the two API paths. It does not identify why v4 returned the empty object. A v1alpha zero result also warrants checking verification because that API can return zero for an unverified location. The CLI refuses an access token that is expired or within 30 seconds of expiry; obtain a fresh token through the normal application lifecycle before running it, without changing credentials manually.
