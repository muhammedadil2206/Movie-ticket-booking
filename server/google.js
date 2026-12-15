import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";

// "Continue with Google": OAuth 2.0 + OpenID Connect with PKCE (same flow as Shelfmark).
// Needs GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI from a Google Cloud project.

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWKS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

const rand = () => randomBytes(32).toString("base64url");

export function createGoogleClient({ clientId, clientSecret, redirectUri }) {
  return {
    /** Starts a sign-in: Google's address plus the secrets to keep until Google sends the person back. */
    start() {
      const state = rand();
      const nonce = rand();
      const verifier = rand();
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const url = new URL(AUTH_URL);
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid email profile",
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: "S256",
        prompt: "select_account",
      }).toString();
      return { url: url.toString(), state, nonce, verifier };
    },

    /** Swaps Google's one-time code for the person's checked details. */
    async finish({ code, verifier, nonce }) {
      const res = await fetch(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
          code_verifier: verifier,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`Google token exchange failed (${res.status})`);
      const { id_token: idToken } = await res.json();
      const { payload } = await jwtVerify(idToken, JWKS, {
        issuer: ["https://accounts.google.com", "accounts.google.com"],
        audience: clientId,
      });
      if (payload.nonce !== nonce) throw new Error("Google sign-in nonce mismatch");
      return {
        sub: payload.sub,
        email: payload.email,
        emailVerified: payload.email_verified === true,
        name: payload.name,
      };
    },
  };
}
