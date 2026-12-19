// The whole way of a change: Claude's tool → queue → iPhone script → Migros → new state back.

import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAuthConfig, loadSessionKey } from "../src/config/env.js";
import { createApp } from "../src/http/app.js";
import { registerTools } from "../src/mcp/server.js";
import { FakeMigros, FakePhone, jwt } from "./support/iphone.js";
import { fakeRedis, testStore } from "./support/store.js";

const BASE = "https://mcp.example.test";
const OWNER = "me@example.com";
const PRODUCTS = [
  { uid: 100, title: "Vollmilch", offer: { price: { advertisedDisplayValue: "1.80" }, quantity: "1l" } },
  { uid: 200, title: "Poulet Schnitzel" },
];

async function setup() {
  let email = OWNER;
  const { redis, data } = fakeRedis();
  const store = testStore(redis);
  const config = loadAuthConfig({
    PUBLIC_BASE_URL: BASE,
    GOOGLE_CLIENT_ID: "g",
    GOOGLE_CLIENT_SECRET: "g",
    ALLOWED_EMAILS: `${OWNER},partner@example.com`,
    AUTH_SECRET: randomBytes(32).toString("base64"),
  });
  const app = createApp({
    config,
    store,
    google: {
      authorizeUrl: ({ state, nonce }) => `https://google.test/auth?${new URLSearchParams({ state, nonce })}`,
      exchange: async () => ({ email, emailVerified: true }),
    },
  });
  const migros = new FakeMigros();
  const phone = new FakePhone(app, migros, BASE);

  // /iphone: Google sign-in, then the page with the script.
  const scriptPage = async (as = OWNER) => {
    email = as;
    const start = await app.request(`${BASE}/iphone/start`);
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    return app.request(`${BASE}/google/callback?${new URLSearchParams({ code: "x", state })}`, {
      headers: { Cookie: (start.headers.get("set-cookie") ?? "").split(";")[0] },
    });
  };
  const script = async () => {
    const html = await (await scriptPage()).text();
    const escaped = /<textarea[^>]*>([\s\S]*?)<\/textarea>/.exec(html)?.[1] ?? "";
    return escaped.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  };

  const server = new McpServer({ name: "t", version: "1" });
  registerTools(server, { store, user: "partner@example.com", checkRate() {}, lookup: async (ids) => PRODUCTS.filter((p) => ids.includes(String(p.uid))) });
  const client = new Client({ name: "t", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    return { error: r.isError === true, text: r.content[0].text, json: r.isError ? undefined : JSON.parse(r.content[0].text) };
  };
  return { app, store, data, migros, phone, scriptPage, script, call, client };
}

let s: Awaited<ReturnType<typeof setup>>;
let code: string;
beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  s = await setup();
  code = await s.script();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Pairing, login and first copy of the account. */
const first = async () => expect(await s.phone.run(code, true)).toContain("Familie: 1 Artikel");
const item = (listId: number, productId: string) => s.migros.lists.find((l) => l.id === listId)?.items.find((i) => i.id === productId);
const waiting = async () => (await s.call("get_sync_status")).json.waiting;
const addPoulet = (quantity = 1, note?: string) => s.call("change_shopping_list", { listId: 1, items: [{ productId: "200", quantity, note }] });
const feasts = () => s.migros.lists.filter((l) => l.name === "Fest");

describe("a change from Claude to Migros", () => {
  it("is queued, applied by the iPhone and then shown as done", async () => {
    await first();
    const r = await s.call("change_shopping_list", {
      listId: 1,
      items: [
        { productId: "200", quantity: 2, note: "Mini" },
        { productId: "100", quantity: 3 },
      ],
    });
    expect(r.json.queued).toMatchObject([
      { name: "Poulet Schnitzel", quantityBefore: 0, quantityAfter: 2 },
      { quantityBefore: 1, quantityAfter: 3 },
    ]);
    expect(item(1, "200")).toBeUndefined();
    const before = (await s.call("get_shopping_list", { listId: 1 })).json;
    expect(before.items).toMatchObject([
      { name: "Vollmilch", quantity: 3, pending: true },
      { quantity: 2, note: "Mini", pending: true },
    ]);

    expect(await s.phone.run(code, false)).toContain("2 Änderungen übertragen");
    expect(item(1, "200")).toMatchObject({ quantity: 2, note: "Mini" });
    expect(item(1, "100")).toMatchObject({ quantity: 3 });
    expect(await waiting()).toEqual([]);
    expect((await s.call("get_shopping_list", { listId: 1 })).json.pendingNote).toBeUndefined();
    expect(s.migros.logins).toBe(1);
  });

  it("removes items, creates, renames and deletes lists, and activates coupons", async () => {
    await first();
    await s.call("change_shopping_list", { listId: 1, items: [{ productId: "100", quantity: 0 }] });
    await s.call("create_shopping_list", { name: "Fest" });
    await s.call("rename_shopping_list", { listId: 1, name: "Wocheneinkauf" });
    expect((await s.call("delete_shopping_list", { listId: 2, confirmName: "Familie" })).error).toBe(true);
    expect((await s.call("delete_shopping_list", { listId: 2, confirmName: "Familienliste" })).error).toBe(false);
    await s.call("set_cumulus_coupon", { ean: "42", active: true });
    expect(await s.phone.run(code, false)).toContain("5 Änderungen");
    expect(s.migros.lists.map((l) => [l.name, l.items.length])).toEqual([
      ["Wocheneinkauf", 0],
      ["Fest", 0],
    ]);
    expect(s.migros.coupons[0].status).toBe("ACTIVE");
  });

  it("does not delete a list that was renamed in the app meanwhile", async () => {
    await first();
    await s.call("delete_shopping_list", { listId: 2, confirmName: "Familienliste" });
    s.migros.lists[1].name = "Wichtig";
    await s.phone.run(code, false);
    expect(s.migros.lists).toHaveLength(2);
    expect((await s.call("get_sync_status")).json.failed[0].error).toContain("heisst inzwischen anders");
  });

  it("applies the good items when Migros refuses one of them", async () => {
    await first();
    const list = { listId: 1, listName: "Familie", type: "PRODUCT", quantity: 1, kind: "item" as const };
    await s.store.add([{ ...list, productId: "bad" }, { ...list, productId: "200" }], OWNER);
    expect(await s.phone.run(code, false)).toContain("1 nicht übernommen");
    expect(item(1, "200")).toBeDefined();
    expect((await s.call("get_sync_status")).json).toMatchObject({ waiting: [], failed: [{ productId: "bad" }] });
  });

  it("sends the last of several changes of one item and keeps its note", async () => {
    await first();
    await addPoulet(1, "Bio");
    await addPoulet(4);
    await s.phone.run(code, false);
    expect(item(1, "200")).toMatchObject({ quantity: 4, note: "Bio" });
    expect(await waiting()).toEqual([]);
  });

  it("keeps changes waiting while Migros is down", async () => {
    await first();
    await addPoulet();
    s.migros.override = (r) => (r.method === "PUT" ? { status: 503, text: "" } : undefined);
    expect(await s.phone.run(code, false)).toBeUndefined();
    expect(await waiting()).toHaveLength(1);
    s.migros.override = () => undefined;
    await s.phone.run(code, false);
    expect(item(1, "200")).toBeDefined();
  });

  it("creates no list twice when Migros' answer is lost", async () => {
    await first();
    await s.call("create_shopping_list", { name: "Fest" });
    s.migros.override = (r) => {
      if (!r.url.endsWith("/v1/list")) return undefined;
      s.migros.answer(r);
      return "offline";
    };
    await s.phone.run(code, false);
    await s.phone.run(code, false);
    expect(feasts()).toHaveLength(1);
  });

  it("does not repeat a change whose report was lost", async () => {
    await first();
    await s.call("create_shopping_list", { name: "Fest" });
    vi.spyOn(s.store, "report").mockRejectedValueOnce(new Error("storage down"));
    await s.phone.run(code, false);
    expect(await waiting()).toHaveLength(1);
    await s.phone.run(code, false);
    expect(feasts()).toHaveLength(1);
    expect(await waiting()).toEqual([]);
  });

  it("drops changes older than 7 days", async () => {
    await first();
    await addPoulet();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 8 * 24 * 3600 * 1000);
    expect((await s.call("get_sync_status")).json).toMatchObject({ waiting: [], failed: [{ productId: "200" }] });
  });

  it("can be taken back before the sync", async () => {
    await first();
    await addPoulet();
    const ids = (await waiting()).map((c: { id: string }) => c.id);
    expect((await s.call("cancel_waiting_changes", { ids })).json.cancelled).toBe(1);
    await s.phone.run(code, false);
    expect(item(1, "200")).toBeUndefined();
  });
});

describe("the tools' checks", () => {
  it("say so when no iPhone has synced yet", async () => {
    expect((await s.call("get_shopping_lists")).text).toContain("set up the iPhone");
  });

  it("ask for a list instead of guessing, until a default is set", async () => {
    await first();
    const change = { items: [{ productId: "200", quantity: 1 }] };
    expect((await s.call("change_shopping_list", change)).text).toContain("No default list");
    await s.call("set_default_list", { listId: 2 });
    expect((await s.call("change_shopping_list", change)).json.list.listId).toBe(2);
  });

  it("tell lists of the same name apart by whether they are shared", async () => {
    s.migros.lists.push({ id: 3, name: "Familie", items: [], collaborators: [{ name: "Lena" }] });
    await first();
    const { lists } = (await s.call("get_shopping_lists")).json;
    expect(lists.filter((l: { name: string }) => l.name === "Familie")).toMatchObject([{ listId: 1 }, { listId: 3, sharedWith: 1 }]);
    expect(JSON.stringify(await s.store.snapshot())).not.toContain("Lena");
  });

  it("queue nothing for unknown products or items that are not there", async () => {
    await first();
    const unknown = { listId: 1, items: [{ productId: "200", quantity: 1 }, { productId: "999", quantity: 1 }] };
    expect((await s.call("change_shopping_list", unknown)).text).toContain("999");
    expect((await addPoulet(0)).error).toBe(true);
    expect(await waiting()).toEqual([]);
  });

  it("mark reading, writing and destructive tools, and offer nothing that orders", async () => {
    const { tools } = await s.client.listTools();
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    for (const n of ["search_products", "get_shopping_list", "get_cumulus", "get_checkout_link"]) expect(hints[n]?.readOnlyHint, n).toBe(true);
    for (const n of ["change_shopping_list", "delete_shopping_list"])
      expect(hints[n], n).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.map((t) => t.name).filter((n) => /order|pay|redeem/.test(n))).toEqual([]);
  });

  it("show Cumulus data without the card number", async () => {
    await first();
    expect((await s.call("get_cumulus")).json.cumulus).toEqual({ pointsThisPeriod: 123, memberships: ["FAMIGROS"] });
    expect((await s.call("get_receipts", { from: "2026-12-13" })).json.count).toBe(0);
    expect((await s.call("get_receipts", { from: "2026-12-12" })).json.count).toBe(1);
  });
});

describe("the iPhone and the Migros login", () => {
  const expire = () => {
    const session = JSON.parse(s.phone.keychain.get("migros-sync.session") ?? "{}");
    s.phone.keychain.set("migros-sync.session", JSON.stringify({ ...session, jwt: jwt(-10) }));
  };
  const passwords = () => s.migros.sent.filter((r) => r.body.includes("password="));

  it("sends the password to login.migros.ch only, and stores nothing readable on the server", async () => {
    await first();
    expect(passwords()).toHaveLength(1);
    expect(passwords()[0].url).toMatch(/^https:\/\/login\.migros\.ch\//);
    expect(s.data.size).toBeGreaterThan(0);
    expect(JSON.stringify([...s.data])).not.toContain("Familie");
    expect(JSON.stringify(await s.store.snapshot())).not.toMatch(/a\+b@x\.ch|p&ä|sid|2099/);
  });

  it("does not contact Migros when nothing is waiting and the copy is fresh", async () => {
    await first();
    const n = s.migros.sent.length;
    expect(await s.phone.run(code, false)).toBeUndefined();
    expect(s.migros.sent.length).toBe(n);
  });

  it("renews the access without a login, and logs in again only when that fails", async () => {
    await first();
    expire();
    await s.phone.run(code, true);
    expect(s.migros.logins).toBe(1);
    expire();
    s.migros.ssoValid = false;
    await s.phone.run(code, true);
    expect(s.migros.logins).toBe(2);
  });

  it("gets a new access when Migros rejects the current one", async () => {
    await first();
    s.migros.tokens.clear();
    expect(await s.phone.run(code, true)).toContain("Familie: 1 Artikel");
    expect(s.migros.logins).toBe(1);
  });

  it("pauses after a wrong password and does not keep it", async () => {
    s.phone.typed = ["a@x.ch", "falsch"];
    expect(await s.phone.run(code, true)).toContain("Passwort nicht angenommen");
    expect(s.phone.keychain.has("migros-sync.login")).toBe(false);
    expect(await s.phone.run(code, true)).toContain("Pause");
    expect(s.migros.logins).toBe(1);
  });

  it("stops before the password at a bot check, and pauses an hour", async () => {
    s.migros.override = (r) =>
      r.url.endsWith("/login/email") ? { status: 403, headers: { "cf-mitigated": "challenge" }, text: "Just a moment..." } : undefined;
    expect(await s.phone.run(code, true)).toContain("BOT-PRÜFUNG");
    expect(passwords()).toEqual([]);
    expect(JSON.parse(s.phone.keychain.get("migros-sync.pause") ?? "{}").until - Date.now()).toBeGreaterThan(59 * 60_000);
  });

  it("asks for a 2FA code by hand only, and stores none", async () => {
    s.migros.otp = true;
    await first();
    expect([...s.phone.keychain.values()].join()).not.toContain("123456");
    expire();
    s.migros.ssoValid = false;
    await addPoulet();
    expect(await s.phone.run(code, false)).toContain("von Hand starten");
    expect(await waiting()).toHaveLength(1);
  });

  it("does nothing in the background before the first login by hand", async () => {
    expect(await s.phone.run(code, false)).toContain("einmal von Hand");
    expect(passwords()).toEqual([]);
    await first();
  });
});

describe("pairing and keys", () => {
  it("is for the owner only", async () => {
    expect((await s.scriptPage("partner@example.com")).status).toBe(403);
    expect((await s.scriptPage("stranger@example.com")).status).toBe(403);
  });

  it("needs a code younger than 15 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expect(await s.phone.run(code, true)).toContain("nicht gekoppelt");
    expect(s.migros.sent).toEqual([]);
  });

  it("closes /sync to everything but the iPhone's own token", async () => {
    for (const headers of [{}, { Authorization: "Bearer x" }] as Array<Record<string, string>>) {
      expect((await s.app.request(`${BASE}/sync`, { headers })).status).toBe(401);
      expect((await s.app.request(`${BASE}/sync`, { method: "POST", headers, body: "{}" })).status).toBe(401);
    }
    const pairCode = /PAIR_CODE = "([^"]+)"/.exec(code)?.[1];
    const paired = await s.app.request(`${BASE}/iphone/pair`, { method: "POST", body: JSON.stringify({ code: pairCode }) });
    const device = { Authorization: `Bearer ${((await paired.json()) as { token: string }).token}` };
    expect((await s.app.request(`${BASE}/sync`, { headers: device })).status).toBe(200);
    expect((await s.app.request(`${BASE}/mcp`, { method: "POST", headers: device })).status).toBe(401);
    expect((await s.app.request(`${BASE}/sync`, { method: "POST", headers: device, body: '{"results":1}' })).status).toBe(400);
  });

  it("needs a SESSION_KEY of 32 random bytes", () => {
    expect(loadSessionKey({ SESSION_KEY: randomBytes(32).toString("base64") })).toHaveLength(32);
    for (const SESSION_KEY of ["", "secret", randomBytes(16).toString("base64"), Buffer.alloc(32).toString("base64")])
      expect(() => loadSessionKey({ SESSION_KEY })).toThrow(/SESSION_KEY/);
  });
});
