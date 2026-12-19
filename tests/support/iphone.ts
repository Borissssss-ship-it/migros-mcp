// A stand-in for Scriptable and for Migros, to run iphone/migros-sync.js as it is.

import type { createApp } from "../../src/http/app.js";

const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<void>;
const L = "https://login.migros.ch";
const S = "https://www.migros.ch";
const form = (token: string) => `<form method="post" action=""><input type="hidden" name="_csrf" value="${token}">`;

interface Reply {
  status: number;
  headers?: Record<string, string>;
  text?: string;
}
interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}
interface FakeList {
  id: number;
  name: string;
  collaborators?: unknown[];
  items: Array<{ id: string; type: string; quantity: number; note?: string }>;
}

export const jwt = (seconds: number) =>
  `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds, n: Math.random() })).toString("base64url")}.s`;

export class FakeMigros {
  lists: FakeList[] = [
    { id: 1, name: "Familie", items: [{ id: "100", type: "PRODUCT", quantity: 1 }] },
    { id: 2, name: "Familienliste", items: [] },
  ];
  coupons = [{ ean: "42", name: "10x Punkte", status: "AVAILABLE" }];
  password = "p&ä =1";
  otp = false;
  ssoValid = false;
  tokens = new Set<string>();
  logins = 0;
  sent: Sent[] = [];
  /** Answers a request differently; undefined means the normal answer. */
  override: (r: Sent) => Reply | "offline" | undefined = () => undefined;

  answer(r: Sent): Reply {
    if (r.url.startsWith(L)) return this.login(r);
    if (r.url.includes("/oauth/authorize?")) return { status: 200, text: JSON.stringify({ url: `${L}/sso` }) };
    if (r.url.includes("/oauth/login-success?")) {
      const token = jwt(3600);
      this.tokens.add(token);
      return { status: 200, text: JSON.stringify({ accessToken: `Bearer ${token}` }) };
    }
    if (!this.tokens.has((r.headers.Authorization ?? "").replace("Bearer ", ""))) return { status: 401, text: "{}" };
    return this.account(r);
  }

  private login(r: Sent): Reply {
    const fields = new URLSearchParams(r.body);
    const to = (Location: string): Reply => ({ status: 302, headers: { Location } });
    const get = r.method === "GET";
    switch (r.url.slice(L.length)) {
      case "/login":
        return { status: 302, headers: { Location: "/login/email", "Set-Cookie": "sid=abc; Path=/" } };
      case "/login/email":
        return get ? { status: 200, text: form("c1") } : to("/login/passkey");
      case "/login/password":
        if (get) return { status: 200, text: form("c2") };
        this.logins++;
        if (fields.get("password") !== this.password) return { status: 200, text: form("c2") };
        if (this.otp) return to("/login/authenticator");
        this.ssoValid = true;
        return to("/done");
      case "/login/authenticator":
        if (get) return { status: 200, text: form("c3") };
        this.ssoValid = fields.get("code") === "123456";
        return this.ssoValid ? to("/done") : { status: 200, text: form("c3") };
      case "/done":
        return { status: 200, text: "ok" };
      case "/sso":
        return to(this.ssoValid ? `${S}/back.html?code=a%2Bb&state=st` : "/login");
    }
    throw new Error(`fake login: ${r.url}`);
  }

  private account(r: Sent): Reply {
    const path = r.url.slice(S.length);
    const body = r.body ? JSON.parse(r.body) : {};
    const ok = (v: unknown): Reply => ({ status: 200, text: JSON.stringify(v) });
    const byId = (id: number) => {
      const list = this.lists.find((l) => l.id === id);
      if (!list) throw new Error(`fake Migros: no list ${id}`);
      return list;
    };
    const details = (l: FakeList) => ok({ shoppingListId: l.id, name: l.name, categories: [{ id: 1, items: l.items }] });
    const at = `${r.method} ${path.split("?")[0]}`;
    switch (at) {
      case "GET /shopping-list/public/v1/lists/overview":
        return ok(this.lists.map((l) => ({ shoppingListId: l.id, shoppingListName: l.name, collaborators: l.collaborators, itemsCount: l.items.length })));
      case "GET /shopping-list/public/v2/list/details":
        return details(byId(Number(path.split("shoppingListId=")[1])));
      case "PUT /shopping-list/public/v3/items": {
        const list = byId(body.shoppingListId);
        if (body.items.some((i: { id: string }) => i.id === "bad")) return { status: 400, text: "{}" };
        for (const i of body.items) {
          const old = list.items.find((x) => x.id === i.id);
          list.items = list.items.filter((x) => x.id !== i.id);
          if (i.quantity) list.items.push({ ...old, ...i });
        }
        return details(list);
      }
      case "POST /shopping-list/public/v1/list": {
        const id = 10 + this.lists.length;
        this.lists.push({ id, name: body.name, items: [] });
        return ok({ shoppingListId: id });
      }
      case "PUT /shopping-list/public/v1/list/rename":
        byId(body.shoppingListId).name = body.shoppingListName;
        return { status: 200 };
      case "GET /retentionapi/public/web/v1/cumulus-profile":
        return ok({ cumulusNumber: "2099", periodToDatePointsBalance: 123, memberships: ["FAMIGROS"] });
      case "GET /retentionapi/public/web/v1/cumulus-coupons":
        return ok(this.coupons);
      case "POST /retentionapi/public/web/v1/cumulus-coupons/42/activate":
        this.coupons[0].status = "ACTIVE";
        return { status: 200 };
      case "GET /retentionapi/public/web/v1/cumulus-bons":
        return ok([]);
      case "GET /retentionapi/public/web/v1/receipts":
        return ok([{ date: "2026-12-12", amount: 42.5 }]);
    }
    if (at.startsWith("DELETE /shopping-list/public/v1/list/delete/")) {
      this.lists = this.lists.filter((l) => !at.endsWith(`/${l.id}`));
      return { status: 200 };
    }
    throw new Error(`fake Migros: ${at}`);
  }
}

export class FakePhone {
  keychain = new Map<string, string>();
  shown: string[] = [];
  typed = ["a+b@x.ch", "p&ä =1"];

  constructor(
    private readonly app: ReturnType<typeof createApp>,
    private readonly migros: FakeMigros,
    private readonly base: string
  ) {}

  /** Runs the script; returns the last thing it showed, if any. */
  async run(script: string, byHand: boolean): Promise<string | undefined> {
    const { app, migros, base, keychain, shown, typed } = this;
    const before = shown.length;
    class Request {
      method = "GET";
      headers: Record<string, string> = {};
      body = "";
      response?: { statusCode: number; headers: Record<string, string>; cookies: never[] };
      onRedirect?: (r: { url: string }) => null;
      constructor(readonly url: string) {}
      async load() {
        let reply: Reply;
        if (this.url.startsWith(base)) {
          const res = await app.request(this.url, { method: this.method, headers: this.headers, body: this.body || undefined });
          reply = { status: res.status, text: await res.text() };
        } else {
          const sent = { method: this.method, url: this.url, headers: this.headers, body: this.body };
          migros.sent.push(sent);
          const special = migros.override(sent);
          if (special === "offline") throw new Error("offline");
          reply = special ?? migros.answer(sent);
        }
        const to = reply.headers?.Location;
        if (to) this.onRedirect?.({ url: new URL(to, this.url).href });
        this.response = { statusCode: reply.status, headers: reply.headers ?? {}, cookies: [] };
        if (!reply.text) throw new Error("empty body");
        return { toRawString: () => reply.text };
      }
    }
    class Alert {
      title = "";
      message = "";
      addTextField() {}
      addSecureTextField() {}
      addAction() {}
      addCancelAction() {}
      async presentAlert() {
        if (!byHand) throw new Error("an alert while nobody is there");
        shown.push(`${this.title}\n${this.message}`);
        return 0;
      }
      textFieldValue(i: number) {
        return this.title === "Migros-Code" ? "123456" : typed[i];
      }
    }
    class Notification {
      title = "";
      body = "";
      async schedule() {
        shown.push(`${this.title}\n${this.body}`);
      }
    }
    const names = {
      Request,
      Alert,
      Notification,
      Keychain: {
        contains: (k: string) => keychain.has(k),
        get: (k: string) => keychain.get(k),
        set: (k: string, v: string) => void keychain.set(k, v),
        remove: (k: string) => void keychain.delete(k),
      },
      Data: { fromBase64String: (s: string) => ({ toRawString: () => Buffer.from(s, "base64").toString("utf8") }) },
      Script: { complete() {} },
      config: { runsInApp: byHand },
      console: { error() {} },
      // These do not exist in Scriptable.
      URL: undefined,
      URLSearchParams: undefined,
      fetch: undefined,
    };
    await new AsyncFunction(...Object.keys(names), script)(...Object.values(names));
    return shown.length > before ? shown.at(-1) : undefined;
  }
}
