import type { Redis } from "../../src/sync/redis.js";
import { Store } from "../../src/sync/store.js";

// Redis in memory: the commands the store uses.
export function fakeRedis() {
  const data = new Map<string, unknown>();
  const made = <T>(k: string, empty: () => T): T => {
    if (!data.has(k)) data.set(k, empty());
    return data.get(k) as T;
  };
  const hash = (k: string) => made(k, () => new Map<string, string>());
  const list = (k: string) => made<string[]>(k, () => []);
  const redis: Redis = async (name, key, ...args) => {
    const k = String(key);
    const a = args.map(String);
    switch (name) {
      case "GET":
        return data.get(k) ?? null;
      case "SET":
        data.set(k, a[0]);
        return "OK";
      case "INCRBY":
        data.set(k, String(Number(data.get(k) ?? 0) + Number(a[0])));
        return Number(data.get(k));
      case "HLEN":
        return hash(k).size;
      case "HSET":
        for (let i = 0; i < a.length; i += 2) hash(k).set(a[i], a[i + 1]);
        return a.length / 2;
      case "HGETALL":
        return [...hash(k)].flat();
      case "HDEL":
        return a.filter((f) => hash(k).delete(f)).length;
      case "LPUSH":
        for (const v of a) list(k).unshift(v);
        return list(k).length;
      case "LTRIM":
        data.set(k, list(k).slice(Number(a[0]), Number(a[1]) + 1));
        return "OK";
      case "LRANGE":
        return list(k).slice(Number(a[0]), Number(a[1]) + 1);
    }
    throw new Error(`fake redis: ${name}`);
  };
  return { redis, data };
}

export const testStore = (redis = fakeRedis().redis) => new Store(redis, new Uint8Array(32).fill(7));
