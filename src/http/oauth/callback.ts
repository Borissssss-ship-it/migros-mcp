// GET /google/callback: checks the Google identity against the allowlist and issues a code.

import type { Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { isAllowedEmail } from "../../config/env.js";
import { GoogleExchangeError } from "../../auth/google.js";
import { seal, unseal, type Claims } from "../../auth/tokens.js";
import { CODE_TTL, NONCE_COOKIE, googleRedirectUri, page, redirectWith, safeEqual, type AuthVariables, type OAuthDeps } from "./shared.js";

// GET /google/callback.
export function mountGoogleCallback<E extends { Variables: AuthVariables }>(
  app: Hono<E>,
  deps: OAuthDeps,
  // Shown instead of a redirect when the sign-in was started on /iphone.
  iphonePage: (c: Context, email: string) => Promise<Response>,
): void {
  const { config } = deps;
  const googleRedirect = googleRedirectUri(config);
  app.get("/google/callback", async (c) => {
    const { code, state } = c.req.query();
    if (!code || !state)
      return page(
        c,
        400,
        "Sign-in failed",
        "Google did not complete the sign-in.",
      );
    let pending: Claims;
    try {
      pending = await unseal(config.keys, "par", state);
    } catch {
      return page(
        c,
        400,
        "Sign-in failed",
        "The sign-in request expired. Start again from Claude.",
      );
    }
    const nonce = getCookie(c, NONCE_COOKIE);
    if (
      !nonce ||
      typeof pending.nonce !== "string" ||
      !safeEqual(nonce, pending.nonce)
    ) {
      return page(
        c,
        400,
        "Sign-in failed",
        "The sign-in was started in a different browser.",
      );
    }

    let identity;
    try {
      identity = await deps.google.exchange({
        code,
        redirectUri: googleRedirect,
        nonce: pending.nonce,
      });
    } catch (e) {
      const reason = e instanceof GoogleExchangeError ? ` (${e.reason})` : "";
      return page(
        c,
        400,
        "Sign-in failed",
        `Google sign-in could not be verified${reason}.`,
      );
    }
    if (!identity.emailVerified || !isAllowedEmail(config, identity.email)) {
      return page(
        c,
        403,
        "Not authorised",
        "This Google account is not allowed to use this server.",
      );
    }

    if (pending.purpose === "iphone") return iphonePage(c, identity.email.toLowerCase());

    const authCode = await seal(
      config.keys,
      "code",
      {
        client_id: pending.client_id,
        redirect_uri: pending.redirect_uri,
        code_challenge: pending.code_challenge,
        email: identity.email.toLowerCase(),
      },
      { ttlSeconds: CODE_TTL },
    );
    return c.redirect(
      redirectWith(String(pending.redirect_uri), {
        code: authCode,
        state: typeof pending.state === "string" ? pending.state : undefined,
      }),
    );
  });
}
