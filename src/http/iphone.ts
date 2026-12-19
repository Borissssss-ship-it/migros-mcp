// The iPhone's side of the server: pairing (/iphone) and the exchange of changes and state (/sync).

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context, Hono } from "hono";
import { setCookie } from "hono/cookie";
import { seal, sign, unseal, verify } from "../auth/tokens.js";
import type { Store } from "../sync/store.js";
import { ReportSchema } from "../sync/types.js";
import { NONCE_COOKIE, PENDING_TTL, googleRedirectUri, page, type AuthVariables, type OAuthDeps } from "./oauth/shared.js";
import { iphoneScriptPage, iphoneStartPage } from "./pages.js";

const PAIR_TTL = 15 * 60;
const DEVICE_TTL = 365 * 24 * 3600;
const MAX_REPORT_BYTES = 2_000_000;

/** After the Google sign-in: the script with a short-lived pairing code, for the owner only. */
export function iphonePage(deps: OAuthDeps) {
  return async (c: Context, email: string): Promise<Response> => {
    if (email !== deps.config.ownerEmail)
      return page(c, 403, "Nicht möglich", "Nur das Konto, dem die Migros-Anmeldung gehört, kann ein iPhone koppeln.");
    const code = await seal(deps.config.keys, "pair", { sub: email }, { ttlSeconds: PAIR_TTL });
    const script = readFileSync(join(process.cwd(), "iphone", "migros-sync.js"), "utf8")
      .replace("__SERVER__", deps.config.baseUrl)
      .replace("__PAIR_CODE__", code);
    c.header("Cache-Control", "no-store");
    return c.html(iphoneScriptPage(script));
  };
}

export function mountIphone<E extends { Variables: AuthVariables }>(app: Hono<E>, deps: OAuthDeps & { store: Store }): void {
  const { config, store } = deps;

  app.get("/iphone", (c) => c.html(iphoneStartPage()));

  app.get("/iphone/start", async (c) => {
    const nonce = randomBytes(16).toString("base64url");
    const state = await seal(config.keys, "par", { purpose: "iphone", nonce }, { ttlSeconds: PENDING_TTL });
    setCookie(c, NONCE_COOKIE, nonce, {
      httpOnly: true,
      secure: config.baseUrl.startsWith("https://"),
      sameSite: "Lax",
      path: "/google/callback",
      maxAge: PENDING_TTL,
    });
    return c.redirect(deps.google.authorizeUrl({ state, nonce, redirectUri: googleRedirectUri(config) }));
  });

  app.post("/iphone/pair", async (c) => {
    c.header("Cache-Control", "no-store");
    const body = (await c.req.json().catch(() => ({}))) as { code?: unknown };
    try {
      const { sub } = await unseal(config.keys, "pair", String(body.code));
      if (sub !== config.ownerEmail) throw new Error("not the owner");
      const token = await sign(config.keys, "dev", { sub }, { ttlSeconds: DEVICE_TTL, audience: `${config.baseUrl}/sync`, issuer: config.baseUrl });
      return c.json({ token });
    } catch {
      return c.json({ error: "invalid_code" }, 401);
    }
  });

  app.use("/sync", async (c, next) => {
    const token = /^Bearer (.+)$/.exec(c.req.header("Authorization") ?? "")?.[1] ?? "";
    try {
      const { sub } = await verify(config.keys, "dev", token, { audience: `${config.baseUrl}/sync`, issuer: config.baseUrl });
      if (sub !== config.ownerEmail) throw new Error("not the owner");
    } catch {
      return c.json({ error: "invalid_token" }, 401);
    }
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.get("/sync", async (c) => {
    const [changes, snapshot] = await Promise.all([store.waiting(), store.snapshot()]);
    return c.json({
      syncedAt: snapshot?.syncedAt ?? null,
      // Who asked for a change is nothing the iPhone needs.
      changes: changes.map(({ by: _by, at: _at, ...change }) => change),
    });
  });

  app.post("/sync", async (c) => {
    const text = await c.req.text();
    let json: unknown;
    try {
      json = text.length <= MAX_REPORT_BYTES ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    const report = ReportSchema.safeParse(json);
    if (!report.success) return c.json({ error: "invalid_report" }, 400);
    await store.report(report.data);
    return c.json({ ok: true });
  });
}
