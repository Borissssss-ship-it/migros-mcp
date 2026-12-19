import { Hono, type MiddlewareHandler } from "hono";
import { handleMcp } from "../mcp/server.js";
import type { Store } from "../sync/store.js";
import { iphonePage, mountIphone } from "./iphone.js";
import { createRateLimiter, requestLog, requireBearer } from "./middleware.js";
import { mountAuthorize } from "./oauth/authorize.js";
import { mountGoogleCallback } from "./oauth/callback.js";
import { mountMetadata } from "./oauth/metadata.js";
import { mountRegister } from "./oauth/register.js";
import type { AuthVariables, OAuthDeps } from "./oauth/shared.js";
import { mountToken } from "./oauth/token.js";
import { infoPage } from "./pages.js";

export interface AppEnv {
  Variables: AuthVariables;
}

export interface AppDeps extends OAuthDeps {
  store: Store;
}

// A person who opens /mcp in a browser gets the info page; Claude's own requests still reach the bearer check.
const redirectBrowsers: MiddlewareHandler = async (c, next) => {
  const accept = c.req.header("Accept") ?? "";
  if (c.req.method === "GET" && !c.req.header("Authorization") && accept.includes("text/html") && !accept.includes("text/event-stream"))
    return c.redirect("/", 302);
  await next();
};

// The whole HTTP app: pages, OAuth for Claude, the iPhone's /sync, and /mcp behind the bearer check.
export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const limit = createRateLimiter();

  app.use(requestLog);
  app.get("/", (c) => c.html(infoPage(deps.config.resource)));
  mountMetadata(app, deps);
  mountRegister(app, deps);
  mountAuthorize(app, deps);
  mountGoogleCallback(app, deps, iphonePage(deps));
  mountToken(app, deps);
  mountIphone(app, deps);
  app.use("/mcp", redirectBrowsers);
  app.use("/mcp", requireBearer<AppEnv>(deps.config));
  app.all("/mcp", (c) => {
    const user = c.get("user");
    return handleMcp(c.req.raw, { store: deps.store, user, checkRate: () => limit(user) });
  });
  app.notFound((c) => c.text("Not found", 404));
  app.onError((err, c) => {
    console.error(JSON.stringify({ path: c.req.path, error: err.name }));
    return c.json({ error: "server_error" }, 500);
  });
  return app;
}
