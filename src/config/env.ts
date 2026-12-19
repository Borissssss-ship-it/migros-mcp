import { deriveKeys, type Keys } from "../auth/tokens.js";

export interface AuthConfig {
  baseUrl: string;
  resource: string;
  googleClientId: string;
  googleClientSecret: string;
  allowedEmails: Set<string>;
  // The first allowed email: the owner of the Migros account, the only one who may pair an iPhone.
  ownerEmail: string;
  keys: Keys;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

// OAuth settings from the environment; a missing variable stops startup.
export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const baseUrl = required(env, "PUBLIC_BASE_URL").replace(/\/+$/, "");
  const emails = required(env, "ALLOWED_EMAILS")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const ownerEmail = emails[0];
  if (!ownerEmail) throw new Error("ALLOWED_EMAILS has no email address");
  return {
    baseUrl,
    resource: `${baseUrl}/mcp`,
    googleClientId: required(env, "GOOGLE_CLIENT_ID"),
    googleClientSecret: required(env, "GOOGLE_CLIENT_SECRET"),
    allowedEmails: new Set(emails),
    ownerEmail,
    keys: deriveKeys(required(env, "AUTH_SECRET")),
  };
}

// Only the emails in ALLOWED_EMAILS may use the server (case-insensitive).
export function isAllowedEmail(config: AuthConfig, email: unknown): email is string {
  return typeof email === "string" && config.allowedEmails.has(email.toLowerCase());
}

// The key for everything stored in Redis: its own secret, apart from AUTH_SECRET.
export function loadSessionKey(env: NodeJS.ProcessEnv = process.env): Uint8Array {
  const value = required(env, "SESSION_KEY");
  const key = Buffer.from(value, "base64");
  if (key.length !== 32 || key.toString("base64") !== value || key.every((b) => b === key[0]))
    throw new Error("SESSION_KEY must be 32 random bytes, base64-encoded (generate it with: openssl rand -base64 32)");
  return new Uint8Array(key);
}

// Upstash Redis over REST. Vercel's integration names the variables KV_REST_API_*, Upstash itself UPSTASH_*.
export function loadRedisConfig(env: NodeJS.ProcessEnv = process.env): { url: string; token: string } {
  return {
    url: env.KV_REST_API_URL?.trim() || required(env, "UPSTASH_REDIS_REST_URL"),
    token: env.KV_REST_API_TOKEN?.trim() || required(env, "UPSTASH_REDIS_REST_TOKEN"),
  };
}
