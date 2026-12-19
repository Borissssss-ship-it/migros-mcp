// Shared parts of the OAuth 2.1 server for Claude custom connectors: token lifetimes,
// redirect URI checks, PKCE, error pages and token issuing. The routes live next to this file.

import { createHash, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import type { AuthConfig } from "../../config/env.js";
import { seal, sign, verify, type Claims } from "../../auth/tokens.js";
import type { GoogleAuth } from "../../auth/google.js";

export const CODE_TTL = 60;
export const PENDING_TTL = 600;
const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 24 * 3600;
// Unix time in seconds, as JWT claims use it.
export const nowSeconds = () => Math.floor(Date.now() / 1000);

// Absolute end of a sign-in: refreshing never extends a session past this.
export const SESSION_MAX = 90 * 24 * 3600;
export const NONCE_COOKIE = "oauth_nonce";
const CLAUDE_CALLBACKS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
]);

export interface OAuthDeps {
  config: AuthConfig;
  google: GoogleAuth;
}

export interface AuthVariables {
  user: string;
}

// The URL, or undefined when the text is not one.
function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

// http://localhost or 127.0.0.1/[::1], which native clients may register with any port.
function isLoopback(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  );
}

// Claude's callbacks and loopback URIs only; anything else is refused at /register.
export function isAllowedRedirectUri(uri: string): boolean {
  if (CLAUDE_CALLBACKS.has(uri)) return true;
  const url = parseUrl(uri);
  return url !== undefined && isLoopback(url) && url.hash === "";
}

// Registered URIs match exactly; loopback URIs match with any port (RFC 8252 §7.3).
export function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  const url = parseUrl(uri);
  if (!url || !isLoopback(url)) return false;
  return registered.some((r) => {
    const reg = parseUrl(r);
    return (
      reg !== undefined &&
      isLoopback(reg) &&
      reg.hostname === url.hostname &&
      reg.pathname === url.pathname &&
      reg.search === url.search
    );
  });
}

// The S256 code challenge for a PKCE verifier.
export function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

// Constant-time string comparison for secrets.
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// A small HTML page for errors shown to the user in the browser.
export function page(
  c: Context,
  status: 400 | 403,
  title: string,
  text: string,
): Response {
  return c.html(
    `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1><p>${text}</p>`,
    status,
  );
}

// An OAuth error response as JSON.
export function oauthError(
  c: Context,
  error: string,
  description: string,
  status: 400 | 401 = 400,
): Response {
  c.header("Cache-Control", "no-store");
  return c.json({ error, error_description: description }, status);
}

// A redirect back to the client with the given query parameters.
export function redirectWith(
  uri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params))
    if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

// The verified claims of a client_id (its redirect_uris and client_name), or undefined if the id is not ours.
export async function readClient(
  deps: OAuthDeps,
  clientId: string,
): Promise<Claims | undefined> {
  try {
    return await verify(deps.config.keys, "cid", clientId);
  } catch {
    return undefined;
  }
}

// sessionEnd: unix seconds after which this sign-in's refresh tokens stop working.
export async function issueTokens(deps: OAuthDeps, email: string, clientId: string, sessionEnd = nowSeconds() + SESSION_MAX) {
  const { config } = deps;
  const accessToken = await sign(
    config.keys,
    "at",
    { sub: email, client_id: clientId },
    {
      ttlSeconds: ACCESS_TTL,
      audience: config.resource,
      issuer: config.baseUrl,
    },
  );
  const refreshToken = await seal(
    config.keys,
    "rt",
    { sub: email, client_id: clientId, session_end: sessionEnd },
    { ttlSeconds: Math.max(1, Math.min(REFRESH_TTL, sessionEnd - nowSeconds())) },
  );
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: refreshToken,
  };
}

// Google sends the user back here after sign-in.
export const googleRedirectUri = (config: AuthConfig) => `${config.baseUrl}/google/callback`;
