import type { ApiError } from "@read/protocol";
import { Hono } from "hono";
import { addressRoutes } from "./addresses";
import { authRoutes, deviceRoutes, requireAuth, sessionRoutes } from "./auth";
import { runCleanup } from "./cleanup";
import { githubClient, routingClient } from "./clients";
import type { AppEnv, Bindings, Deps } from "./env";
import { handleInbound } from "./inbound";
import { ApiFailure } from "./lib/errors";
import { mailRoutes, meRoutes, senderRoutes } from "./mail";

export function defaultDeps(env: Bindings): Deps {
  return { github: githubClient(env), routing: routingClient(env), now: () => new Date(), fetch: (...a) => fetch(...a) };
}

export function createApp(makeDeps: (env: Bindings) => Deps = defaultDeps) {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    c.set("deps", makeDeps(c.env));
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof ApiFailure) {
      const body: ApiError = { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } };
      return c.json(body, err.status);
    }
    console.error(err);
    const body: ApiError = { error: { code: "INTERNAL", message: "Something went wrong on the server." } };
    return c.json(body, 500);
  });

  app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "Not found." } } satisfies ApiError, 404));

  app.get("/healthz", (c) => c.text("ok"));
  app.route("/v1/auth", authRoutes);

  const authed = new Hono<AppEnv>();
  authed.use("*", requireAuth);
  authed.route("/auth", sessionRoutes);
  authed.route("/me", meRoutes);
  authed.route("/devices", deviceRoutes);
  authed.route("/addresses", addressRoutes);
  authed.route("/mail", mailRoutes);
  authed.route("/senders", senderRoutes);
  app.route("/v1", authed);

  return app;
}

const app = createApp();

export default {
  fetch: app.fetch,
  async email(message, env, _ctx) {
    await handleInbound(message, env, { now: () => new Date() });
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runCleanup(env, defaultDeps(env)).then((r) => console.log("cleanup", r)));
  },
} satisfies ExportedHandler<Bindings>;
