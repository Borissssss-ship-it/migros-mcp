// Vercel entry point: every route is rewritten here (see vercel.json).

import { handle } from "hono/vercel";
import { createGoogleAuth } from "../src/auth/google.js";
import { loadAuthConfig, loadRedisConfig, loadSessionKey } from "../src/config/env.js";
import { createApp } from "../src/http/app.js";
import { upstash } from "../src/sync/redis.js";
import { Store } from "../src/sync/store.js";

const config = loadAuthConfig();
const store = new Store(upstash(loadRedisConfig()), loadSessionKey());
const handler = handle(createApp({ config, google: createGoogleAuth(config), store }));

export const GET = handler;
export const POST = handler;
export const DELETE = handler;
export const OPTIONS = handler;
