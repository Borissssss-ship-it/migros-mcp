// GET /authorize: checks the client and PKCE, then sends the user to Google sign-in.

import { randomBytes } from "node:crypto";
import type { Hono } from "hono";
import { setCookie } from "hono/cookie";
import { seal } from "../../auth/tokens.js";
import { NONCE_COOKIE, PENDING_TTL, googleRedirectUri, page, readClient, redirectMatches, redirectWith, type AuthVariables, type OAuthDeps } from "./shared.js";

// GET /authorize.
export function mountAuthorize<E extends { Variables: AuthVariables }>(app: Hono<E>, deps: OAuthDeps): void {
  const { config } = deps;
  const googleRedirect = googleRedirectUri(config);
  app.get("/authorize", async (c) => {
    const q = c.req.query();
    const client = q.client_id
      ? await readClient(deps, q.client_id)
      : undefined;
    const registered = Array.isArray(client?.redirect_uris)
      ? (client.redirect_uris as string[])
      : [];
    // Without a valid client and redirect URI there is nowhere safe to redirect errors to.
    if (
      !client ||
      !q.redirect_uri ||
      !redirectMatches(registered, q.redirect_uri)
    ) {
      return page(c, 400, "Invalid request", "Unknown client or redirect URI.");
    }
    if (q.response_type !== "code") {
      return c.redirect(
        redirectWith(q.redirect_uri, {
          error: "unsupported_response_type",
          state: q.state,
        }),
      );
    }
    if (!q.code_challenge || q.code_challenge_method !== "S256") {
      return c.redirect(
        redirectWith(q.redirect_uri, {
          error: "invalid_request",
          error_description: "PKCE S256 required",
          state: q.state,
        }),
      );
    }
    if (
      q.resource &&
      q.resource !== config.resource &&
      q.resource !== config.baseUrl
    ) {
      return c.redirect(
        redirectWith(q.redirect_uri, {
          error: "invalid_target",
          state: q.state,
        }),
      );
    }

    // The pending request travels in Google's state parameter; a cookie
    // binds it to this browser.
    const nonce = randomBytes(16).toString("base64url");
    const pending = await seal(
      config.keys,
      "par",
      {
        client_id: q.client_id,
        redirect_uri: q.redirect_uri,
        code_challenge: q.code_challenge,
        state: q.state,
        nonce,
      },
      { ttlSeconds: PENDING_TTL },
    );
    setCookie(c, NONCE_COOKIE, nonce, {
      httpOnly: true,
      secure: config.baseUrl.startsWith("https://"),
      sameSite: "Lax",
      path: "/google/callback",
      maxAge: PENDING_TTL,
    });
    return c.redirect(
      deps.google.authorizeUrl({
        state: pending,
        nonce,
        redirectUri: googleRedirect,
      }),
    );
  });
}
