# TechnovaHub Business frontend

React and Vite workspace for TechnovaHub Business.

## Run locally

From PowerShell with the backend running on port 5000:

```powershell
Set-Location 'D:\TechnovaHub-Business\frontend'
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
npm.cmd ci
npm.cmd run dev -- --host localhost --port 5173 --strictPort
```

Open http://localhost:5173. Set `VITE_API_URL` to the backend origin without an API path. The backend must allow the exact frontend origin through `CLIENT_URL`. For a production build, run `npm.cmd run build` and serve `dist` with a fallback to `index.html` for frontend routes.

## Workspace behavior

- Authentication uses the backend's bearer JWT and verifies the current user through `/api/auth/me`. The token is scoped to browser tab storage so a full-page Google OAuth redirect can return to the same session.
- Google authorization starts from Business Profiles or Settings. The authenticated connect request includes browser credentials, then navigates the same tab to the Google consent URL. Set the backend's `FRONTEND_URL` to a frontend URL such as `http://localhost:5173/business-profiles`. The frontend and API must be same-site for the OAuth state cookie. The status endpoint is the source of truth after the redirect.
- Post drafts, local preview images, and planned dates are saved per user in the current browser. Local plans appear on the calendar. To publish, choose the TechnovaHub business, Google account, and location, then review and explicitly confirm. Business owners link a Google location to their business before members can manage its posts through their own Google access. Published media uses public HTTPS URLs. The Google posts tab displays status returned by Google.
- The Business Profiles and Locations pages retrieve the connected user’s Google accounts and locations. The dashboard counts accessible locations across all pages. Both Google Business Profile APIs require access on the Google Cloud project.
- Reviews shows Google ratings, comments, and business replies for the selected linked location. Reply creation, editing, and deletion require confirmation. Google moderation status is displayed when available.
- Analytics and AI generation show unavailable states until their backend integrations are available.

Use `npm.cmd run lint` to check the source.
