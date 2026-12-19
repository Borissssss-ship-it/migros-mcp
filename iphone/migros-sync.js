// Migros Sync für Scriptable: holt Wünsche aus dem Claude-Connector, trägt sie ins
// Migros-Konto ein und schickt den neuen Stand zurück. Bestellt und bezahlt nie.
// E-Mail, Passwort und Anmeldung liegen nur im Schlüsselbund dieses iPhones und gehen
// nur an login.migros.ch, nie an den Connector.

const SERVER = "__SERVER__";
const PAIR_CODE = "__PAIR_CODE__";

const LOGIN = "https://login.migros.ch";
const SHOP = "https://www.migros.ch";
const BACK = SHOP + "/m-login-silent-login-redirect.html";
const JSON_ACCEPT = { Accept: "application/json, text/plain, */*" };
const FRESH_MINUTES = 30;
const RECEIPT_DAYS = 90;
const LOCK_SECONDS = 120;
const MINUTE = 60 * 1000;
// Von Hand gestartet: nur dann darf das Skript etwas fragen.
const byHand = config.runsInApp;

const box = {
  get(name) {
    const key = "migros-sync." + name;
    if (!Keychain.contains(key)) return null;
    try {
      return JSON.parse(Keychain.get(key));
    } catch (e) {
      return null;
    }
  },
  set(name, value) {
    Keychain.set("migros-sync." + name, JSON.stringify(value));
  },
  drop(name) {
    if (Keychain.contains("migros-sync." + name)) Keychain.remove("migros-sync." + name);
  },
};

// Ein Fehler, nach dem nichts mehr versucht wird. Offene Änderungen bleiben in der Warteschlange.
function stop(message, extra) {
  return Object.assign(new Error(message), { stop: true }, extra || {});
}

// ---------- Migros: Verbindung ----------

let jar = {};
let jwt = "";
let passwordSent = false;

function hostOf(url) {
  const m = /^https:\/\/([^\/?#:@]+)(?=[\/?#]|$)/i.exec(url);
  const host = m ? m[1].toLowerCase() : "";
  if (host !== "migros.ch" && !host.endsWith(".migros.ch")) {
    throw new Error("Adresse ausserhalb von migros.ch, gestoppt");
  }
  return host;
}

function resolve(loc, base) {
  const s = loc.replace(/&amp;/g, "&");
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
  if (s.startsWith("//")) return "https:" + s;
  if (s.startsWith("/")) return "https://" + hostOf(base) + s;
  const clean = base.split("#")[0].split("?")[0];
  if (s.startsWith("?")) return clean + s;
  return clean.replace(/[^\/]*$/, "") + s;
}

function param(url, name) {
  const query = (url.split("#")[0].split("?")[1] || "").split("&");
  for (const part of query) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1).replace(/\+/g, " "));
  }
  return null;
}

function header(response, name) {
  const headers = response.headers || {};
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? String(headers[key]) : "";
}

function keepCookies(host, response) {
  const bag = (jar[host] = jar[host] || {});
  const raw = header(response, "set-cookie");
  if (raw) {
    for (const line of raw.split(/,(?=\s*[^;,=\s]+=)/)) {
      const pair = line.split(";")[0];
      const i = pair.indexOf("=");
      if (i < 1) continue;
      const name = pair.slice(0, i).trim();
      if (/;\s*max-age=(0|-\d+)\s*(;|$)/i.test(line)) delete bag[name];
      else bag[name] = pair.slice(i + 1).trim();
    }
  } else {
    for (const c of response.cookies || []) if (c.name) bag[c.name] = c.value;
  }
}

async function send(url, options) {
  const o = options || {};
  const host = hostOf(url);
  if (o.form && host !== "login.migros.ch") throw new Error("Formular führt nicht zu login.migros.ch, gestoppt");
  const r = new Request(url);
  r.method = o.method || (o.form ? "POST" : "GET");
  r.timeoutInterval = 20;
  const headers = Object.assign({ Accept: "text/html", "Accept-Language": "de-CH,de;q=0.9" }, o.headers || {});
  const cookies = Object.entries(jar[host] || {}).map(([k, v]) => k + "=" + v).join("; ");
  if (cookies) headers.Cookie = cookies;
  if (o.form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    headers.Origin = LOGIN;
    headers.Referer = url;
    r.body = Object.entries(o.form).map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&");
  }
  if (o.json !== undefined) {
    headers["Content-Type"] = "application/json";
    r.body = JSON.stringify(o.json);
  }
  r.headers = headers;
  let next = null;
  r.onRedirect = (to) => {
    next = to.url;
    return null;
  };
  let text = "";
  try {
    const data = await r.load();
    text = (data && data.toRawString()) || "";
  } catch (e) {
    if (!next && !(r.response && r.response.statusCode)) throw stop("keine Verbindung zu Migros", { unclear: true });
  }
  const response = r.response || {};
  keepCookies(host, response);
  const location = header(response, "location") || next;
  const status = response.statusCode || (next ? 302 : 0);
  if (status === 429) throw stop("Migros bremst gerade (429)", { slowDown: true });
  const bot = header(response, "cf-mitigated") === "challenge" || /challenge-platform|cf-chl-|Just a moment\.\.\./i.test(text);
  if (bot && !/name="_csrf"/.test(text)) throw stop("BOT-PRÜFUNG: Migros lässt die Anmeldung gerade nicht zu (" + status + ")", { slowDown: true });
  return { status, text, location: location ? resolve(location, url) : null };
}

function csrf(page) {
  const m = /name="_csrf"[^>]*value="([^"]+)"/.exec(page.text);
  if (!m) throw new Error("Anmeldeformular nicht gefunden (Status " + page.status + ")");
  return m[1];
}

function formUrl(page, url) {
  const m = /<form[^>]+action="([^"]*)"/.exec(page.text);
  return m && m[1] ? resolve(m[1], url) : url;
}

async function ask(title, message, fields) {
  const a = new Alert();
  a.title = title;
  a.message = message;
  for (const f of fields) f.secret ? a.addSecureTextField(f.label, "") : a.addTextField(f.label, "");
  a.addAction("Weiter");
  a.addCancelAction("Abbrechen");
  if ((await a.presentAlert()) === -1) throw new Error("abgebrochen");
  return fields.map((_, i) => a.textFieldValue(i));
}

// ---------- Migros: Anmeldung ----------

function saveSession() {
  box.set("session", { jar, jwt });
}

function usable(token) {
  if (!token) return false;
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const text = Data.fromBase64String(part + "=".repeat((4 - (part.length % 4)) % 4)).toRawString();
    return JSON.parse(text).exp * 1000 > Date.now() + MINUTE;
  } catch (e) {
    return false;
  }
}

// Holt mit den gespeicherten Cookies einen neuen Zugang, ohne Passwort. false: Anmeldung abgelaufen.
async function silentLogin() {
  const api = SHOP + "/authentication/public/v1/api/oauth/";
  let page = await send(
    api + "authorize?redirectUri=" + encodeURIComponent(BACK) + "&withLoginPrompt=false&claimType=LOGIN&authorizationNotRequired=true",
    { headers: JSON_ACCEPT }
  );
  if (page.status !== 200) throw stop("Zugang holen: Status " + page.status);
  page = await send(JSON.parse(page.text).url);
  const code = page.location && param(page.location, "code");
  const state = page.location && param(page.location, "state");
  if (!code || !state) return false;
  page = await send(
    api + "login-success?code=" + encodeURIComponent(code) + "&state=" + encodeURIComponent(state) +
      "&redirectUri=" + encodeURIComponent(BACK) + "&authorizationNotRequired=true",
    { headers: JSON_ACCEPT }
  );
  if (page.status !== 200) throw stop("Zugang holen: Status " + page.status);
  const body = JSON.parse(page.text);
  jwt = String(body.accessToken || body.access_token || body.token || "").replace(/^bearer\s+/i, "");
  if (!jwt) return false;
  saveSession();
  return true;
}

async function fullLogin() {
  let login = box.get("login");
  if (!login) {
    if (!byHand) throw stop("Bitte «Migros Sync» einmal von Hand in Scriptable starten und anmelden", { tell: true });
    const [email, password] = await ask(
      "Migros-Anmeldung",
      "Gespeichert wird nur im Schlüsselbund dieses iPhones. Die Daten gehen nur an Migros.",
      [{ label: "Migros-E-Mail" }, { label: "Passwort", secret: true }]
    );
    if (!email.trim() || !password) throw stop("E-Mail oder Passwort fehlt, nichts gesendet");
    login = { email: email.trim(), password };
  }

  jar = {};
  jwt = "";
  let page = await send(LOGIN + "/login");
  if (page.location) page = await send(page.location);
  page = await send(LOGIN + "/login/email", { form: { _csrf: csrf(page), authenticationPayload: "", email: login.email } });
  if (!page.location) {
    box.drop("login");
    throw stop("E-Mail nicht angenommen. Bitte von Hand starten und neu eingeben", { tell: true });
  }
  let url = page.location.includes("/login/passkey") ? LOGIN + "/login/password" : page.location;

  page = await send(url);
  passwordSent = true;
  page = await send(formUrl(page, url), { form: { _csrf: csrf(page), password: login.password } });
  if (!page.location) {
    box.drop("login");
    throw stop("Passwort nicht angenommen. Bitte von Hand starten und neu eingeben", { tell: true });
  }
  url = page.location.includes("/login/passkey") ? LOGIN + "/login/authenticator" : page.location;

  if (/\/login\/(authenticator|second|totp|otp)/.test(url)) {
    // Der Code wird nie gespeichert.
    if (!byHand) throw stop("Migros verlangt einen Code. Bitte «Migros Sync» von Hand starten", { tell: true });
    const [code] = await ask("Migros-Code", "Aktueller 6-stelliger Code:", [{ label: "Code", secret: true }]);
    if (!/^\d{6}$/.test(code.trim())) throw stop("kein 6-stelliger Code");
    page = await send(url);
    page = await send(formUrl(page, url), { form: { _csrf: csrf(page), code: code.trim() } });
    if (!page.location) throw stop("Code nicht angenommen");
    url = page.location;
  }

  for (let i = 0; i < 10 && url; i++) url = (await send(url, { headers: { Accept: "text/html,application/json" } })).location;
  if (!(await silentLogin())) throw stop("Migros hat die Anmeldung nicht bestätigt");
  box.set("login", login);
}

// Migros sperrt Anschlüsse, die sich zu oft melden: nach jedem Fehler doppelt so lange warten, höchstens einen Tag.
function takeBreak(firstMinutes) {
  const fails = ((box.get("pause") || {}).fails || 0) + 1;
  box.set("pause", { fails, until: Date.now() + Math.min(24 * 60, firstMinutes * Math.pow(2, fails - 1)) * MINUTE });
}

async function connect(renew) {
  const saved = box.get("session") || {};
  jar = saved.jar || {};
  jwt = saved.jwt || "";
  const pause = box.get("pause");
  if (pause && pause.until > Date.now()) {
    const at = new Date(pause.until).toLocaleTimeString("de-CH", { hour: "2-digit", minute: "2-digit" });
    throw stop("Pause, damit Migros das iPhone nicht sperrt. Weiter ab " + at + " Uhr");
  }
  if (!renew && usable(jwt)) return;
  try {
    if (!Object.keys(jar).length || !(await silentLogin())) await fullLogin();
    box.drop("pause");
  } catch (e) {
    // Nach 429 oder Bot-Prüfung macht der Ablauf unten eine längere Pause.
    if (passwordSent && !e.slowDown) takeBreak(15);
    e.stop = true;
    throw e;
  }
}

// ---------- Migros: Daten ----------

async function migros(method, path, json, retried) {
  const page = await send(SHOP + path, {
    method,
    json,
    headers: Object.assign({}, JSON_ACCEPT, {
      Authorization: "Bearer " + jwt,
      "migros-language": "de",
      "Accept-Language": "de",
      "peer-id": "website-js-1143.0.0",
      Origin: SHOP,
      Referer: SHOP + "/de",
    }),
  });
  if (page.status === 401) {
    if (retried) throw stop("Migros nimmt den Zugang nicht an (401)");
    await connect(true);
    return migros(method, path, json, true);
  }
  if (page.status >= 500 || page.status < 200) throw stop("Migros antwortet gerade nicht (" + page.status + ")", { unclear: true });
  if (page.status >= 300) throw Object.assign(new Error("Migros lehnt ab (" + page.status + ")"), { status: page.status });
  if (!page.text) return null;
  try {
    return JSON.parse(page.text);
  } catch (e) {
    throw stop("Migros hat unverständlich geantwortet", { unclear: true });
  }
}

const LISTS = "/shopping-list/public/";
const CARD = "/retentionapi/public/web/v1/";
const overview = async () => (await migros("GET", LISTS + "v1/lists/overview")) || [];
const itemsOf = (list) => ((list && list.categories) || []).reduce((all, c) => all.concat(c.items || []), []);

async function putItems(listId, changes) {
  const items = changes.map((c) => Object.assign({ id: c.productId, quantity: c.quantity, type: c.type }, c.note === undefined ? {} : { note: c.note }));
  const after = await migros("PUT", LISTS + "v3/items", { shoppingListId: listId, items });
  if (!after || !Array.isArray(after.categories)) return changes.map((c) => ({ id: c.id, ok: true }));
  const now = new Map(itemsOf(after).map((i) => [String(i.id), i.quantity]));
  return changes.map((c) =>
    (now.get(c.productId) || 0) === c.quantity ? { id: c.id, ok: true } : { id: c.id, ok: false, error: "Migros hat die Menge nicht übernommen" }
  );
}

const refused = (c, e) => {
  if (e.stop) throw e;
  return { id: c.id, ok: false, error: e.message };
};

// Aufeinanderfolgende Artikel derselben Liste in einer Anfrage; lehnt Migros sie ab, einzeln.
async function applyItems(group) {
  const last = new Map();
  for (const c of group) {
    const before = last.get(c.productId);
    last.set(c.productId, c.note === undefined && before ? Object.assign({}, c, { note: before.note }) : c);
  }
  const changes = [...last.values()];
  let results;
  try {
    results = await putItems(group[0].listId, changes);
  } catch (e) {
    if (e.stop) throw e;
    results = [];
    for (const c of changes) {
      try {
        results.push(...(await putItems(c.listId, [c])));
      } catch (e2) {
        results.push(refused(c, e2));
      }
    }
  }
  const byId = new Map(results.map((r) => [r.id, r]));
  // Von einer späteren Änderung desselben Artikels überholt: gleiches Ergebnis wie diese.
  return group.map((c) => Object.assign({}, byId.get(last.get(c.productId).id), { id: c.id }));
}

async function applyOne(c) {
  try {
    if (c.kind === "coupon") {
      if (!/^\d+$/.test(c.ean)) throw new Error("ungültiger Coupon");
      await migros("POST", CARD + "cumulus-coupons/" + c.ean + "/" + (c.active ? "activate" : "deactivate"), {});
    } else if (c.kind === "list_create") {
      try {
        await migros("POST", LISTS + "v1/list", { name: c.name });
      } catch (e) {
        // Nicht wiederholen, sonst gäbe es die Liste womöglich zweimal.
        if (e.unclear) throw new Error("keine klare Antwort, bitte in der Migros-App prüfen");
        throw e;
      }
    } else if (c.kind === "list_rename") {
      await migros("PUT", LISTS + "v1/list/rename", { shoppingListId: c.listId, shoppingListName: c.name });
    } else if (c.kind === "list_delete") {
      const lists = await overview();
      const list = lists.find((l) => l.shoppingListId === c.listId);
      if (list) {
        if (list.shoppingListName !== c.listName) throw new Error("Liste heisst inzwischen anders, nicht gelöscht");
        if (lists.length < 2) throw new Error("einzige Liste, nicht gelöscht");
        await migros("DELETE", LISTS + "v1/list/delete/" + Number(c.listId));
      }
    } else {
      throw new Error("unbekannte Änderung, bitte das Skript neu kopieren");
    }
    return { id: c.id, ok: true };
  } catch (e) {
    return refused(c, e);
  }
}

// Jedes Ergebnis wird sofort gemerkt: Bricht etwas ab, wird nichts doppelt eingetragen.
async function applyAll(changes) {
  const done = box.get("results") || [];
  const seen = new Set(done.map((r) => r.id));
  const open = changes.filter((c) => !seen.has(c.id));
  for (let i = 0; i < open.length; ) {
    let end = i + 1;
    if (open[i].kind === "item") while (end < open.length && open[end].kind === "item" && open[end].listId === open[i].listId) end++;
    done.push(...(open[i].kind === "item" ? await applyItems(open.slice(i, end)) : [await applyOne(open[i])]));
    box.set("results", done);
    i = end;
  }
}

const swissDay = (time) => new Date(time).toLocaleDateString("en-CA", { timeZone: "Europe/Zurich" });
const text = (value, max) => (typeof value === "string" && value ? value.slice(0, max) : undefined);
const rows = (data, key) => (Array.isArray(data) ? data : (data && data[key]) || []);

async function readAccount() {
  const lists = [];
  for (const l of await overview()) {
    const details = await migros("GET", LISTS + "v2/list/details?shoppingListId=" + Number(l.shoppingListId));
    lists.push({
      id: l.shoppingListId,
      name: String(l.shoppingListName || ""),
      // Nur ob und mit wie vielen, nicht mit wem.
      sharedWith: Array.isArray(l.collaborators) ? l.collaborators.length : undefined,
      items: itemsOf(details).map((i) => ({
        id: String(i.id),
        type: String(i.type || "PRODUCT"),
        quantity: typeof i.quantity === "number" ? i.quantity : 1,
        name: text(i.name || i.title || i.term, 300),
        note: text(i.note, 500),
      })),
    });
  }
  const snapshot = { lists };
  // Cumulus ist Zugabe: Fehlt ein Teil, behält der Connector den alten Stand.
  const extra = async (name, read) => {
    try {
      snapshot[name] = await read();
    } catch (e) {
      if (name === "cumulus" && e.status === 404) snapshot.cumulus = null;
    }
  };
  await extra("cumulus", async () => {
    const c = await migros("GET", CARD + "cumulus-profile");
    return { pointsThisPeriod: c.periodToDatePointsBalance, memberships: c.memberships };
  });
  await extra("coupons", async () =>
    rows(await migros("GET", CARD + "cumulus-coupons"), "coupons").map((c) => ({
      ean: String(c.ean),
      name: c.name,
      subtitle: c.subtitle,
      description: c.description,
      status: c.status,
      canActivate: c.status === "AVAILABLE" && !c.activationDisabled,
      discountAmount: c.discountAmount,
      discountType: c.discountType,
      minimumPurchase: c.minimumPurchase,
      expiryDate: c.expiryDate,
      redeemableAt: c.redeemableAt,
    }))
  );
  await extra("bons", async () => rows(await migros("GET", CARD + "cumulus-bons"), "bons"));
  await extra("receipts", async () =>
    rows(
      await migros(
        "GET",
        CARD + "receipts?startDate=" + swissDay(Date.now() - RECEIPT_DAYS * 24 * 60 * MINUTE) + "&endDate=" + swissDay(Date.now()) + "&supermarketOnly=true&limit=100"
      ),
      "receipts"
    )
  );
  return snapshot;
}

// ---------- Connector ----------

async function server(method, path, json, token) {
  const r = new Request(SERVER + path);
  r.method = method;
  r.timeoutInterval = 30;
  r.headers = Object.assign({ "Content-Type": "application/json" }, token ? { Authorization: "Bearer " + token } : {});
  if (json !== undefined) r.body = JSON.stringify(json);
  // Der Schlüssel geht nur an den Connector selbst, nie an eine andere Adresse.
  r.onRedirect = () => null;
  let data = null;
  try {
    data = JSON.parse((await r.load()).toRawString());
  } catch (e) {
    if (!r.response || !r.response.statusCode) throw stop("keine Verbindung zum Connector");
  }
  const status = r.response.statusCode;
  if (status === 401) return null;
  if (status !== 200 || !data) throw stop("Connector antwortet nicht richtig (" + status + ")");
  return data;
}

async function connector(method, json) {
  const token = box.get("device");
  const answer = token && (await server(method, "/sync", json, token));
  if (answer) return answer;
  const paired = await server("POST", "/iphone/pair", { code: PAIR_CODE });
  if (!paired || !paired.token) {
    throw stop("iPhone nicht gekoppelt. Bitte das Skript auf " + SERVER + "/iphone neu kopieren", { tell: true });
  }
  box.set("device", paired.token);
  const again = await server(method, "/sync", json, paired.token);
  if (!again) throw stop("Connector nimmt dieses iPhone nicht an", { tell: true });
  return again;
}

// ---------- Ablauf ----------

async function run() {
  const { changes, syncedAt } = await connector("GET");
  const fresh = syncedAt && Date.now() - Date.parse(syncedAt) < FRESH_MINUTES * MINUTE;
  if (!byHand && !changes.length && !box.get("results") && fresh) return null;

  await connect(false);
  let failure = null;
  try {
    await applyAll(changes);
  } catch (e) {
    failure = e;
  }
  const results = box.get("results") || [];
  let snapshot;
  if (!failure) {
    try {
      snapshot = await readAccount();
    } catch (e) {
      failure = e;
    }
  }
  if (results.length || snapshot) {
    await connector("POST", { results, snapshot });
    box.drop("results");
  }
  saveSession();
  if (failure) throw failure;
  return { done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok), lists: snapshot.lists };
}

async function tell(title, message) {
  if (byHand) {
    const a = new Alert();
    a.title = title;
    a.message = message;
    a.addAction("OK");
    await a.presentAlert();
  } else {
    const n = new Notification();
    n.title = title;
    n.body = message;
    await n.schedule();
  }
}

const lock = box.get("lock");
if (lock && Date.now() - lock < LOCK_SECONDS * 1000) {
  if (byHand) await tell("Migros Sync", "Läuft bereits. Bitte in zwei Minuten nochmals versuchen.");
} else {
  box.set("lock", Date.now());
  try {
    const r = await run();
    if (r && (byHand || r.done || r.failed.length)) {
      const lines = [r.done === 1 ? "1 Änderung übertragen." : r.done + " Änderungen übertragen."];
      if (r.failed.length) lines.push(r.failed.length + " nicht übernommen: " + r.failed[0].error);
      if (byHand) for (const l of r.lists) lines.push(l.name + ": " + l.items.length + " Artikel");
      await tell("Migros Sync", lines.join("\n"));
    }
  } catch (e) {
    if (e.slowDown) takeBreak(60);
    if (byHand || e.tell) await tell("Migros Sync gestoppt", e.message);
    else console.error(e.message);
  } finally {
    box.drop("lock");
  }
}
Script.complete();
