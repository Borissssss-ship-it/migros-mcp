// The few Redis commands the store needs, over Upstash's REST API.

export type Redis = (...command: Array<string | number>) => Promise<unknown>;

export function upstash({ url, token }: { url: string; token: string }): Redis {
  return async (...command) => {
    const res = await fetch(url, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(command),
    });
    const body = (await res.json().catch(() => ({}))) as { result?: unknown; error?: string };
    if (!res.ok || body.error) throw new Error(`The connector's storage failed (${res.status})`);
    return body.result ?? null;
  };
}
