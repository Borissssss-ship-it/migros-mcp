import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { loadAuthConfig, type AuthConfig } from "../../config/env.js";
import { deriveKeys } from "../../auth/tokens.js";
import { GoogleExchangeError, type GoogleAuth, type GoogleIdentity } from "../../auth/google.js";
import { testStore } from "../../../tests/support/store.js";

const BASE = "https://mcp.example.test";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

function makeConfig(overrides: { secret?: string; allowed?: string } = {}): AuthConfig {
  return loadAuthConfig({
    PUBLIC_BASE_URL: BASE,
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
    ALLOWED_EMAILS: overrides.allowed ?? "Me@Example.com, partner@example.com",
    AUTH_SECRET: overrides.secret ?? SECRET,
  });
}

const SECRET = randomBytes(32).toString("base64");

function fakeGoogle(identity: () => GoogleIdentity): GoogleAuth {
  return {
    authorizeUrl: ({ state, nonce }) => `https://google.test/auth?${new URLSearchParams({ state, nonce })}`,
    exchange: async () => identity(),
  };
}

function setup(opts: { config?: AuthConfig; identity?: GoogleIdentity } = {}) {
  let identity: GoogleIdentity = opts.identity ?? { email: "me@example.com", emailVerified: true };
  const app = createApp({ config: opts.config ?? makeConfig(), google: fakeGoogle(() => identity), store: testStore() });
  return {
    app,
    setIdentity: (i: GoogleIdentity) => {
      identity = i;
    },
  };
}

type App = ReturnType<typeof setup>["app"];

const req = (app: App, path: string, init?: RequestInit) => app.request(`${BASE}${path}`, init);

const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");

async function register(app: App, redirectUris: string[] = [CALLBACK]) {
  return req(app, "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: redirectUris }),
  });
}

async function clientId(app: App): Promise<string> {
  return ((await (await register(app)).json()) as { client_id: string }).client_id;
}

async function authorize(app: App, id: string, params: Record<string, string> = {}) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: id,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "claude-state",
    ...params,
  });
  return req(app, `/authorize?${q}`);
}

// Runs authorize + Google callback; returns the callback response.
async function signIn(app: App, id: string) {
  const res = await authorize(app, id);
  const google = new URL(res.headers.get("location") ?? "");
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return req(app, `/google/callback?${new URLSearchParams({ code: "google-code", state: google.searchParams.get("state") ?? "" })}`, {
    headers: { Cookie: cookie },
  });
}

async function codeFor(app: App, id: string): Promise<string> {
  const res = await signIn(app, id);
  return new URL(res.headers.get("location") ?? "").searchParams.get("code") ?? "";
}

function token(app: App, fields: Record<string, string>) {
  return req(app, "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

async function tokens(app: App, id: string) {
  const code = await codeFor(app, id);
  const res = await token(app, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: CALLBACK });
  return (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
}

function listTools(app: App, accessToken?: string) {
  return req(app, "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("discovery", () => {
  it("rejects /mcp without a token and points to the metadata", async () => {
    const { app } = setup();
    const res = await listTools(app);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`);
  });

  it("publishes metadata Claude needs", async () => {
    const { app } = setup();
    const pr = (await (await req(app, "/.well-known/oauth-protected-resource")).json()) as Record<string, unknown>;
    expect(pr).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
    const as = (await (await req(app, "/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(as).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${BASE}/token`,
      registration_endpoint: `${BASE}/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      grant_types_supported: ["authorization_code", "refresh_token"],
    });
  });
});

describe("registration", () => {
  it("accepts Claude callbacks and loopback URIs", async () => {
    const { app } = setup();
    expect((await register(app, [CALLBACK, "https://claude.com/api/mcp/auth_callback"])).status).toBe(201);
    expect((await register(app, ["http://localhost:6274/oauth/callback"])).status).toBe(201);
  });

  it("rejects a foreign redirect URI", async () => {
    const { app } = setup();
    const res = await register(app, ["https://evil.example/callback"]);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_redirect_uri" });
  });
});

describe("authorization code flow", () => {
  it("issues tokens that open /mcp", async () => {
    const { app } = setup();
    const id = await clientId(app);
    const signIn1 = await signIn(app, id);
    const back = new URL(signIn1.headers.get("location") ?? "");
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    expect(back.searchParams.get("state")).toBe("claude-state");

    const t = await tokens(app, id);
    expect(t.expires_in).toBe(3600);
    const res = await listTools(app, t.access_token);
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain("get_shopping_list");
  });

  it("rejects a wrong PKCE verifier", async () => {
    const { app } = setup();
    const id = await clientId(app);
    const code = await codeFor(app, id);
    const res = await token(app, { grant_type: "authorization_code", code, code_verifier: "wrong", client_id: id, redirect_uri: CALLBACK });
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("rejects a code older than 60 seconds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { app } = setup();
    const id = await clientId(app);
    const code = await codeFor(app, id);
    vi.setSystemTime(Date.now() + 61_000);
    const res = await token(app, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: CALLBACK });
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("refuses an unregistered redirect URI at authorize and at token", async () => {
    const { app } = setup();
    const id = await clientId(app);
    expect((await authorize(app, id, { redirect_uri: "https://claude.com/api/mcp/auth_callback" })).status).toBe(400);
    const code = await codeFor(app, id);
    const res = await token(app, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: "https://claude.com/api/mcp/auth_callback" });
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("requires PKCE S256", async () => {
    const { app } = setup();
    const id = await clientId(app);
    const res = await authorize(app, id, { code_challenge_method: "plain" });
    expect(new URL(res.headers.get("location") ?? "").searchParams.get("error")).toBe("invalid_request");
  });

  it("refuses a callback from another browser (nonce cookie missing)", async () => {
    const { app } = setup();
    const id = await clientId(app);
    const google = new URL((await authorize(app, id)).headers.get("location") ?? "");
    const res = await req(app, `/google/callback?${new URLSearchParams({ code: "x", state: google.searchParams.get("state") ?? "" })}`);
    expect(res.status).toBe(400);
  });
});

describe("a failed Google exchange", () => {
  it("shows Google's error code and issues nothing", async () => {
    const google = fakeGoogle(() => {
      throw new GoogleExchangeError(401, "invalid_client");
    });
    const app = createApp({ config: makeConfig(), google, store: testStore() });
    const res = await signIn(app, await clientId(app));
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).toContain("(invalid_client)");
  });
});

describe("allowlist", () => {
  it("shows 'not authorised' and issues no code for an email outside the list", async () => {
    const { app } = setup({ identity: { email: "stranger@example.com", emailVerified: true } });
    const res = await signIn(app, await clientId(app));
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).toContain("Not authorised");
  });

  it("refuses an unverified email even if it is on the list", async () => {
    const { app } = setup({ identity: { email: "me@example.com", emailVerified: false } });
    expect((await signIn(app, await clientId(app))).status).toBe(403);
  });

  it("matches emails case-insensitively", async () => {
    const { app } = setup({ identity: { email: "ME@example.COM", emailVerified: true } });
    expect((await signIn(app, await clientId(app))).status).toBe(302);
  });

  it("rejects refresh and access after the email is removed", async () => {
    const { app } = setup();
    const id = await clientId(app);
    const t = await tokens(app, id);
    const { app: reduced } = setup({ config: makeConfig({ allowed: "partner@example.com" }) });
    const res = await token(reduced, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: id });
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
    expect((await listTools(reduced, t.access_token)).status).toBe(401);
  });
});

describe("refresh and revocation", () => {
  it("refreshes with a valid refresh token", async () => {
    const { app } = setup();
    const id = await clientId(app);
    const t = await tokens(app, id);
    const res = await token(app, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: id });
    const next = (await res.json()) as { access_token: string };
    expect((await listTools(app, next.access_token)).status).toBe(200);
  });

  it("ends a sign-in after 90 days, however often it is refreshed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { app } = setup();
    const id = await clientId(app);
    let rt = (await tokens(app, id)).refresh_token;
    const day = 24 * 3600 * 1000;
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(Date.now() + 29 * day);
      const res = await token(app, { grant_type: "refresh_token", refresh_token: rt, client_id: id });
      expect(res.status, `refresh ${i + 1}`).toBe(200);
      rt = ((await res.json()) as { refresh_token: string }).refresh_token;
    }
    vi.setSystemTime(Date.now() + 4 * day); // day 91
    const late = await token(app, { grant_type: "refresh_token", refresh_token: rt, client_id: id });
    expect(late.status).toBe(400);
    expect(await late.text()).toMatch(/invalid_grant/);
  });

  it("invalidates client_id, codes and tokens when AUTH_SECRET rotates", async () => {
    const { app } = setup();
    const id = await clientId(app);
    const code = await codeFor(app, id);
    const t = await tokens(app, id);
    const { app: rotated } = setup({ config: makeConfig({ secret: randomBytes(32).toString("base64") }) });
    expect((await authorize(rotated, id)).status).toBe(400);
    const codeRes = await token(rotated, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: CALLBACK });
    expect(await codeRes.json()).toMatchObject({ error: "invalid_grant" });
    const refreshRes = await token(rotated, { grant_type: "refresh_token", refresh_token: t.refresh_token });
    expect(await refreshRes.json()).toMatchObject({ error: "invalid_grant" });
    expect((await listTools(rotated, t.access_token)).status).toBe(401);
  });

  it("does not accept a refresh token as an access token", async () => {
    const { app } = setup();
    const t = await tokens(app, await clientId(app));
    expect((await listTools(app, t.refresh_token)).status).toBe(401);
  });
});

describe("logging", () => {
  it("never logs codes, tokens, state or client ids", async () => {
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    const { app } = setup();
    const id = await clientId(app);
    const code = await codeFor(app, id);
    const t = await tokens(app, id);
    await token(app, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: id });
    await listTools(app, t.access_token);

    const logged = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [id, code, t.access_token, t.refresh_token, "google-code", "claude-state", verifier]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe("AUTH_SECRET", () => {
  it("needs real base64 of at least 32 random bytes", () => {
    expect(() => deriveKeys(randomBytes(32).toString("base64"))).not.toThrow();
    expect(() => deriveKeys(randomBytes(48).toString("base64"))).not.toThrow();
    // A passphrase whose stray characters base64 would skip, too few bytes, one repeated byte.
    expect(() => deriveKeys("my migros secret, it is very long and nobody will guess it!!")).toThrow(/openssl rand/);
    expect(() => deriveKeys(randomBytes(31).toString("base64"))).toThrow(/at least 32/);
    expect(() => deriveKeys("A".repeat(44))).toThrow(/random bytes/);
  });
});
