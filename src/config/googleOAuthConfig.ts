/**
 * Public Google OAuth 2.0 Client configuration for direct Google Sign-In & Google Drive API.
 *
 * Security invariant:
 * - Contains ONLY public OAuth Client ID (never embeds any `client_secret` and never uses Firebase SDK).
 * - Overrideable via `VITE_GOOGLE_CLIENT_ID` at build time.
 */
export const DEFAULT_GOOGLE_WEB_CLIENT_ID =
  '569387661562-03dfv6tatavf1rs8qoormv1b49255812.apps.googleusercontent.com';

export function getGoogleOAuthClientId(): string {
  const fromEnv =
    typeof import.meta !== 'undefined' && import.meta.env
      ? (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)
      : undefined;
  const trimmed = typeof fromEnv === 'string' ? fromEnv.trim() : '';
  return trimmed || DEFAULT_GOOGLE_WEB_CLIENT_ID;
}
