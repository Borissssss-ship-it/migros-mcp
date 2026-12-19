// The connector's memory in Redis. Every value is AES-256-GCM encrypted with a
// key of its own (SESSION_KEY), so the storage provider sees only ciphertext.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Redis } from "./redis.js";
import type { Change, ChangeBody, FailedChange, List, Report, Snapshot } from "./types.js";

const CHANGES = "migros:changes";
const SEQUENCE = "migros:sequence";
const SNAPSHOT = "migros:snapshot";
const FAILED = "migros:failed";
const DEFAULT_LIST = "migros:default-list";

/** Older changes are not applied any more: nobody expects last week's wish to appear on the list. */
export const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const KEEP_FAILED = 20;
const MAX_WAITING = 300;

export class Store {
  constructor(
    private readonly redis: Redis,
    private readonly key: Uint8Array
  ) {}

  private encrypt(value: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
  }

  /** undefined for nothing stored, or for a value from before SESSION_KEY was changed. */
  private decrypt<T>(value: unknown): T | undefined {
    if (typeof value !== "string") return undefined;
    try {
      const raw = Buffer.from(value, "base64");
      const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as T;
    } catch {
      return undefined;
    }
  }

  async add(bodies: ChangeBody[], by: string): Promise<Change[]> {
    if (bodies.length === 0) return [];
    const waiting = Number(await this.redis("HLEN", CHANGES));
    if (waiting + bodies.length > MAX_WAITING) throw new Error("Too many changes are waiting for the iPhone. Sync first.");
    const last = Number(await this.redis("INCRBY", SEQUENCE, bodies.length));
    const at = new Date().toISOString();
    const changes = bodies.map((b, i): Change => ({ ...b, id: String(last - bodies.length + 1 + i), by, at }));
    await this.redis("HSET", CHANGES, ...changes.flatMap((c) => [c.id, this.encrypt(c)]));
    return changes;
  }

  /** The waiting changes, oldest first. Expired ones are moved to the failed ones. */
  async waiting(): Promise<Change[]> {
    const flat = ((await this.redis("HGETALL", CHANGES)) ?? []) as string[];
    const changes: Change[] = [];
    for (let i = 1; i < flat.length; i += 2) {
      const change = this.decrypt<Change>(flat[i]);
      if (change) changes.push(change);
    }
    changes.sort((a, b) => Number(a.id) - Number(b.id));
    const expired = changes.filter((c) => Date.now() - Date.parse(c.at) > MAX_AGE_MS);
    await this.fail(expired.map((c) => ({ ...c, error: "nicht innert 7 Tagen übertragen, verfallen" })));
    return changes.filter((c) => !expired.includes(c));
  }

  private async fail(failed: FailedChange[]): Promise<void> {
    if (failed.length === 0) return;
    await this.redis("LPUSH", FAILED, ...failed.map((f) => this.encrypt(f)));
    await this.redis("LTRIM", FAILED, 0, KEEP_FAILED - 1);
    await this.redis("HDEL", CHANGES, ...failed.map((f) => f.id));
  }

  async failed(): Promise<FailedChange[]> {
    const all = ((await this.redis("LRANGE", FAILED, 0, KEEP_FAILED - 1)) ?? []) as string[];
    return all.map((v) => this.decrypt<FailedChange>(v)).filter((f): f is FailedChange => f !== undefined);
  }

  /** Takes waiting changes back; returns how many there were. */
  async cancel(ids: string[]): Promise<number> {
    return ids.length ? Number(await this.redis("HDEL", CHANGES, ...ids)) : 0;
  }

  async snapshot(): Promise<Snapshot | undefined> {
    return this.decrypt<Snapshot>(await this.redis("GET", SNAPSHOT));
  }

  /** What the iPhone did, and the account's state after it. */
  async report({ results, snapshot }: Report): Promise<void> {
    if (results.length) {
      const waiting = new Map((await this.waiting()).map((c) => [c.id, c]));
      await this.fail(
        results.flatMap((r) => {
          const change = waiting.get(r.id);
          return change && !r.ok ? [{ ...change, error: r.error ?? "von Migros abgelehnt" }] : [];
        })
      );
      const done = results.filter((r) => r.ok).map((r) => r.id);
      if (done.length) await this.redis("HDEL", CHANGES, ...done);
    }
    if (snapshot) {
      const given = Object.fromEntries(Object.entries(snapshot).filter(([, v]) => v !== undefined));
      const next = { ...(await this.snapshot()), ...given, syncedAt: new Date().toISOString() };
      await this.redis("SET", SNAPSHOT, this.encrypt(next));
    }
  }

  async defaultListId(): Promise<number | undefined> {
    const value = Number(await this.redis("GET", DEFAULT_LIST));
    return value > 0 ? value : undefined;
  }

  async setDefaultList(id: number): Promise<void> {
    await this.redis("SET", DEFAULT_LIST, id);
  }
}

/** The lists as they will look once the waiting changes are on them. */
export function withChanges(lists: List[], changes: Change[]): List[] {
  const out = lists.map((l) => ({ ...l, items: l.items.map((i) => ({ ...i })) }));
  for (const c of changes) {
    if (c.kind === "coupon" || c.kind === "list_create") continue;
    const list = out.find((l) => l.id === c.listId);
    if (!list) continue;
    if (c.kind === "list_rename") {
      list.name = c.name;
      continue;
    }
    if (c.kind === "list_delete") {
      out.splice(out.indexOf(list), 1);
      continue;
    }
    const at = list.items.findIndex((i) => i.id === c.productId);
    if (c.quantity === 0) {
      if (at >= 0) list.items.splice(at, 1);
    } else if (at >= 0) {
      const old = list.items[at];
      list.items[at] = { ...old, quantity: c.quantity, note: c.note ?? old.note, name: old.name ?? c.name };
    } else {
      list.items.push({ id: c.productId, type: c.type, quantity: c.quantity, name: c.name, note: c.note });
    }
  }
  return out;
}
