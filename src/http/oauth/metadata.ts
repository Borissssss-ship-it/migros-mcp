// OAuth metadata: the protected resource (/mcp) and the authorization server.

import type { Context, Hono } from "hono";
import type { AuthVariables, OAuthDeps } from "./shared.js";

// The two .well-known metadata routes Claude reads first.
export function mountMetadata<E extends { Variables: AuthVariables }>(app: Hono<E>, deps: OAuthDeps): void {
  const { config } = deps;
  const protectedResource = (c: Context) =>
    c.json({
      resource: config.resource,
      authorization_servers: [config.baseUrl],
      bearer_methods_supported: ["header"],
    });
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

  app.get("/.well-known/oauth-authorization-server", (c) =>
    c.json({
      issuer: config.baseUrl,
      authorization_endpoint: `${config.baseUrl}/authorize`,
      token_endpoint: `${config.baseUrl}/token`,
      registration_endpoint: `${config.baseUrl}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    }),
  );
}
