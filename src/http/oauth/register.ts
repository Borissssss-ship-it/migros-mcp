// POST /register: stateless dynamic client registration.

import type { Hono } from "hono";
import { sign } from "../../auth/tokens.js";
import { isAllowedRedirectUri, oauthError, type AuthVariables, type OAuthDeps } from "./shared.js";

// POST /register.
export function mountRegister<E extends { Variables: AuthVariables }>(app: Hono<E>, deps: OAuthDeps): void {
  const { config } = deps;
  // Stateless DCR: the client_id is a signed record of the redirect URIs.
  app.post("/register", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as
      { redirect_uris?: unknown; client_name?: unknown } | undefined;
    const uris = body?.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      !uris.every((u): u is string => typeof u === "string")
    ) {
      return oauthError(
        c,
        "invalid_redirect_uri",
        "redirect_uris must be a non-empty list of strings",
      );
    }
    if (!uris.every(isAllowedRedirectUri)) {
      return oauthError(
        c,
        "invalid_redirect_uri",
        "Only Claude callback and loopback redirect URIs are allowed",
      );
    }
    const clientName =
      typeof body?.client_name === "string"
        ? body.client_name.slice(0, 100)
        : undefined;
    const clientId = await sign(config.keys, "cid", {
      redirect_uris: uris,
      client_name: clientName,
    });
    return c.json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: clientName,
        redirect_uris: uris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      201,
    );
  });
}
