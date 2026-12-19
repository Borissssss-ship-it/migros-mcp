import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthConfig } from "../config/env.js";
import { createGoogleAuth } from "./google.js";

const CLIENT_ID = "client-123.apps.googleusercontent.com";
const config = { googleClientId: CLIENT_ID, googleClientSecret: "secret" } as AuthConfig;

let privateKey: CryptoKey;
let otherKey: CryptoKey;
let jwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  privateKey = pair.privateKey;
  otherKey = (await generateKeyPair("RS256")).privateKey;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const idToken = (claims: Record<string, unknown>, opts: { key?: CryptoKey; exp?: string } = {}) =>
  new SignJWT({ email: "me@example.com", email_verified: true, nonce: "n1", ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer((claims.iss as string) ?? "https://accounts.google.com")
    .setAudience((claims.aud as string) ?? CLIENT_ID)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "5m")
    .sign(opts.key ?? privateKey);

// Google's token endpoint answers with the given ID token; the JWKS serves the test key.
function stubGoogle(token: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://www.googleapis.com/oauth2/v3/certs")) return Response.json({ keys: [jwk] });
      if (url.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ id_token: token });
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
}

const exchange = () => createGoogleAuth(config).exchange({ code: "c", redirectUri: "https://x/google/callback", nonce: "n1" });

describe("Google identity checks", () => {
  it("accepts a valid ID token and reports the email and its verification", async () => {
    stubGoogle(await idToken({}));
    await expect(exchange()).resolves.toEqual({ email: "me@example.com", emailVerified: true });
    stubGoogle(await idToken({ email_verified: false }));
    await expect(exchange()).resolves.toEqual({ email: "me@example.com", emailVerified: false });
  });

  it("refuses a token for another client, from another issuer, with another nonce or without email", async () => {
    stubGoogle(await idToken({ aud: "someone-else.apps.googleusercontent.com" }));
    await expect(exchange()).rejects.toThrow(/aud/);
    stubGoogle(await idToken({ iss: "https://evil.example" }));
    await expect(exchange()).rejects.toThrow(/iss/);
    stubGoogle(await idToken({ nonce: "other" }));
    await expect(exchange()).rejects.toThrow(/nonce mismatch/);
    stubGoogle(await idToken({ email: undefined }));
    await expect(exchange()).rejects.toThrow(/no email/);
  });

  it("refuses an expired token and one signed with another key", async () => {
    stubGoogle(await idToken({}, { exp: "-1m" }));
    await expect(exchange()).rejects.toThrow(/exp/);
    stubGoogle(await idToken({}, { key: otherKey }));
    await expect(exchange()).rejects.toThrow(/signature/);
  });
});
