// POST /token: authorization code and refresh token exchange (PKCE S256; refresh tokens stay valid until they expire).

import type { Hono } from "hono";
import { isAllowedEmail } from "../../config/env.js";
import { unseal, type Claims } from "../../auth/tokens.js";
import { SESSION_MAX, issueTokens, nowSeconds, oauthError, pkceS256, safeEqual, type AuthVariables, type OAuthDeps } from "./shared.js";

// POST /token.
export function mountToken<E extends { Variables: AuthVariables }>(app: Hono<E>, deps: OAuthDeps): void {
  const { config } = deps;
  app.post("/token", async (c) => {
    const body = await c.req.parseBody();
    const field = (name: string) =>
      typeof body[name] === "string" ? (body[name] as string) : undefined;
    const grantType = field("grant_type");
    c.header("Cache-Control", "no-store");

    if (grantType === "authorization_code") {
      const code = field("code");
      const verifier = field("code_verifier");
      const clientId = field("client_id");
      const redirectUri = field("redirect_uri");
      if (!code || !verifier || !clientId || !redirectUri)
        return oauthError(
          c,
          "invalid_request",
          "code, code_verifier, client_id and redirect_uri are required",
        );
      let claims: Claims;
      try {
        claims = await unseal(config.keys, "code", code);
      } catch {
        return oauthError(
          c,
          "invalid_grant",
          "Invalid or expired authorization code",
        );
      }
      if (claims.client_id !== clientId || claims.redirect_uri !== redirectUri)
        return oauthError(
          c,
          "invalid_grant",
          "Code was issued to another client or redirect URI",
        );
      if (
        typeof claims.code_challenge !== "string" ||
        !safeEqual(pkceS256(verifier), claims.code_challenge)
      )
        return oauthError(c, "invalid_grant", "PKCE verification failed");
      if (!isAllowedEmail(config, claims.email))
        return oauthError(c, "invalid_grant", "User is no longer allowed");
      return c.json(await issueTokens(deps, claims.email, clientId));
    }

    // Refresh tokens are stateless and not single-use: each refresh issues a new pair, the old
    // token stays valid until it expires, and the allowlist is checked again. To revoke access,
    // remove the email or rotate AUTH_SECRET.
    if (grantType === "refresh_token") {
      const refreshToken = field("refresh_token");
      if (!refreshToken)
        return oauthError(c, "invalid_request", "refresh_token is required");
      let claims: Claims;
      try {
        claims = await unseal(config.keys, "rt", refreshToken);
      } catch {
        return oauthError(
          c,
          "invalid_grant",
          "Invalid or expired refresh token",
        );
      }
      const clientId = field("client_id");
      if (clientId && clientId !== claims.client_id)
        return oauthError(
          c,
          "invalid_grant",
          "Refresh token was issued to another client",
        );
      if (!isAllowedEmail(config, claims.sub))
        return oauthError(c, "invalid_grant", "User is no longer allowed");
      // Tokens from before session_end existed start their 90 days now.
      const sessionEnd = typeof claims.session_end === "number" ? claims.session_end : nowSeconds() + SESSION_MAX;
      if (sessionEnd <= nowSeconds())
        return oauthError(c, "invalid_grant", "Session expired, sign in again");
      return c.json(
        await issueTokens(deps, claims.sub, String(claims.client_id), sessionEnd),
      );
    }

    return oauthError(
      c,
      "unsupported_grant_type",
      "Only authorization_code and refresh_token are supported",
    );
  });
}
