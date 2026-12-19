// Google sign-in (OIDC, scopes `openid email`), used only to learn who the
// user is. Tests replace this with a fake.

import { createRemoteJWKSet, jwtVerify } from "jose";
import type { AuthConfig } from "../config/env.js";

export interface GoogleIdentity {
  email: string;
  emailVerified: boolean;
}

export interface GoogleAuth {
  authorizeUrl(params: {
    state: string;
    nonce: string;
    redirectUri: string;
  }): string;
  exchange(params: {
    code: string;
    redirectUri: string;
    nonce: string;
  }): Promise<GoogleIdentity>;
}

const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs"),
);

// Google sign-in for /authorize: the authorize URL with a nonce, and the code exchange that checks the ID token.
export function createGoogleAuth(config: AuthConfig): GoogleAuth {
  return {
    authorizeUrl({ state, nonce, redirectUri }) {
      const url = new URL(GOOGLE_AUTHORIZE);
      url.search = new URLSearchParams({
        client_id: config.googleClientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid email",
        state,
        nonce,
        prompt: "select_account",
      }).toString();
      return url.toString();
    },

    async exchange({ code, redirectUri, nonce }) {
      const res = await fetch(GOOGLE_TOKEN, {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: config.googleClientId,
          client_secret: config.googleClientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      });
      if (!res.ok)
        throw new Error(`Google token exchange failed (${res.status})`);
      const { id_token: idToken } = (await res.json()) as { id_token?: string };
      if (!idToken) throw new Error("Google returned no ID token");
      const { payload } = await jwtVerify(idToken, GOOGLE_JWKS, {
        issuer: ["https://accounts.google.com", "accounts.google.com"],
        audience: config.googleClientId,
      });
      if (payload.nonce !== nonce)
        throw new Error("Google ID token nonce mismatch");
      if (typeof payload.email !== "string")
        throw new Error("Google ID token has no email");
      return {
        email: payload.email,
        emailVerified: payload.email_verified === true,
      };
    },
  };
}
