import { google } from 'googleapis';

export const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/business.manage';
export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

export function createGoogleOAuthClient({ clientId, clientSecret, redirectUri }) {
  function newClient() {
    return new google.auth.OAuth2({
      clientId, clientSecret, redirectUri,
      transporterOptions: { signal: AbortSignal.timeout(10_000) },
    });
  }

  return {
    authorizeUrl(state, challenge) {
      return newClient().generateAuthUrl({
        scope: [GOOGLE_SCOPE, GOOGLE_DRIVE_SCOPE],
        access_type: 'offline',
        prompt: 'consent',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
    },

    async exchange(code, verifier) {
      const { tokens } = await newClient().getToken({ code, codeVerifier: verifier });
      return tokens;
    },

    async refresh(refreshToken) {
      const client = newClient();
      let issuedTokens;
      // The library copies the old refresh token over the response after emitting this event.
      client.once('tokens', (tokens) => { issuedTokens = { ...tokens }; });
      client.setCredentials({ refresh_token: refreshToken });
      const { credentials } = await client.refreshAccessToken();
      return issuedTokens ?? credentials;
    },

    async revoke(refreshToken) {
      await newClient().transporter.request({
        url: 'https://oauth2.googleapis.com/revoke',
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        data: new URLSearchParams({ token: refreshToken }),
      });
    },
  };
}
