// Request middleware for the HTTP app.

import type { MiddlewareHandler } from "hono";
import { verify } from "../auth/tokens.js";
import { isAllowedEmail, type AuthConfig } from "../config/env.js";
import { RateLimitError } from "../errors.js";
import type { AuthVariables } from "./oauth/shared.js";

// Best-effort, per instance: at most `max` calls per user within `windowMs`.
export function createRateLimiter(max = 120, windowMs = 10 * 60_000) {
  const calls = new Map<string, number[]>();
  return (user: string) => {
    const now = Date.now();
    const recent = (calls.get(user) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      calls.set(user, recent);
      throw new RateLimitError(Math.ceil((windowMs - (now - recent[0]!)) / 1000));
    }
    recent.push(now);
    calls.set(user, recent);
  };
}

// Log method, path (never the query string: it carries codes and state)
// and status. No headers, no bodies.
export const requestLog: MiddlewareHandler = async (c, next) => {
  const started = Date.now();
  await next();
  console.log(JSON.stringify({ method: c.req.method, path: c.req.path, status: c.res.status, ms: Date.now() - started }));
};

// /mcp needs an access token from /token for an allowed email; sets the "user" variable.
export function requireBearer<E extends { Variables: AuthVariables }>(
  config: AuthConfig,
): MiddlewareHandler<E> {
  const challenge = `Bearer resource_metadata="${config.baseUrl}/.well-known/oauth-protected-resource"`;
  return async (c, next) => {
    const header = c.req.header("Authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    let email: unknown;
    if (token) {
      try {
        email = (
          await verify(config.keys, "at", token, {
            audience: config.resource,
            issuer: config.baseUrl,
          })
        ).sub;
      } catch {
        email = undefined;
      }
    }
    if (!isAllowedEmail(config, email)) {
      c.header(
        "WWW-Authenticate",
        token ? `${challenge}, error="invalid_token"` : challenge,
      );
      return c.json({ error: "invalid_token" }, 401);
    }
    c.set("user", email);
    await next();
  };
}
