// GitHub sign-in with two PKCE layers (app ↔ server, server ↔ GitHub), refresh-token
// rotation with reuse detection, and the bearer-token middleware.
import {
  DEEP_LINK_CALLBACK,
  type DeviceRecord,
  type ExchangeRequest,
  type ExchangeResponse,
  type RefreshRequest,
  type RefreshResponse,
  type TokenPair,
} from "@read/protocol";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppEnv, Bindings } from "./env";
import { newId, pkceChallenge, randomToken, sha256Hex, timingSafeEqual } from "./lib/crypto";
import { fail } from "./lib/errors";
import { signAccessToken, verifyAccessToken } from "./lib/jwt";
import { addMs, HOUR, iso, MINUTE } from "./lib/time";
import { getUser, profileOf, type UserRow } from "./users";

const PENDING_TTL = 10 * MINUTE;
const LOGIN_CODE_TTL = MINUTE;
const ACCESS_TTL_SEC = 15 * 60;

const STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

export function parseRedirect(raw: string | undefined): { kind: "deeplink" } | { kind: "loopback"; port: number } | null {
  if (raw === "deeplink") return { kind: "deeplink" };
  const m = /^loopback:(\d{1,5})$/.exec(raw ?? "");
  if (m) {
    const port = Number(m[1]);
    if (port >= 1024 && port <= 65535) return { kind: "loopback", port };
  }
  return null;
}

function callbackTarget(redirect: string, params: Record<string, string>): string {
  const r = parseRedirect(redirect);
  const base = r?.kind === "loopback" ? `http://127.0.0.1:${r.port}/callback` : DEEP_LINK_CALLBACK;
  return `${base}?${new URLSearchParams(params).toString()}`;
}

function githubCallbackUrl(env: Bindings) {
  return `${env.PUBLIC_URL}/v1/auth/github/callback`;
}

async function limit(binding: RateLimit | undefined, key: string) {
  if (!binding) return;
  const { success } = await binding.limit({ key });
  if (!success) throw fail(429, "RATE_LIMITED", "Too many requests. Try again in a minute.");
}

function clientIp(req: Request) {
  return req.headers.get("cf-connecting-ip") ?? "local";
}

const LANDING_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function landingPage(target: string, ok: boolean): string {
  const esc = target.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const title = ok ? "Signed in to Quire" : "Sign-in was cancelled";
  const body = ok ? "Returning to Quire…" : "Return to Quire to try again.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>${title}</title><meta http-equiv="refresh" content="0;url=${esc}">
<style>:root{color-scheme:light dark}body{margin:0;font:0.9375rem/1.5 -apple-system,system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;background:light-dark(#fff,#141518);color:light-dark(#222,#f2f3f7)}
main{text-align:center;padding:24px}a{display:inline-block;margin-top:12px;padding:8px 16px;border-radius:8px;background:light-dark(#222,#f2f3f7);color:light-dark(#fff,#141518);text-decoration:none}</style>
</head><body><main><h1>${title}</h1><p>${body}</p><a href="${esc}">Open Quire</a><p><small>You can close this tab afterwards.</small></p></main></body></html>`;
}

async function issueTokens(env: Bindings, userId: string, deviceId: string, now: Date): Promise<{ pair: TokenPair; refreshHash: string }> {
  const nowSec = Math.floor(now.getTime() / 1000);
  const accessToken = await signAccessToken(env.JWT_PRIVATE_JWK, { sub: userId, did: deviceId, iat: nowSec, exp: nowSec + ACCESS_TTL_SEC });
  const refreshToken = `${deviceId}.${randomToken(32)}`;
  return {
    pair: { accessToken, accessTokenExpiresAt: iso(new Date((nowSec + ACCESS_TTL_SEC) * 1000)), refreshToken },
    refreshHash: await sha256Hex(refreshToken),
  };
}

function clip(s: unknown, max: number, fallback: string): string {
  return typeof s === "string" && s.trim() ? s.trim().slice(0, max) : fallback;
}

export const authRoutes = new Hono<AppEnv>()
  .get("/github/start", async (c) => {
    await limit(c.env.AUTH_LIMIT, `start:${clientIp(c.req.raw)}`);
    const state = c.req.query("state");
    const challenge = c.req.query("code_challenge");
    const method = c.req.query("code_challenge_method") ?? "S256";
    const redirect = c.req.query("redirect");
    if (!state || !STATE_RE.test(state)) throw fail(400, "BAD_REQUEST", "state is missing or malformed.");
    if (!challenge || !CHALLENGE_RE.test(challenge) || method !== "S256") {
      throw fail(400, "BAD_REQUEST", "An S256 code_challenge is required.");
    }
    if (!parseRedirect(redirect)) throw fail(400, "BAD_REQUEST", "redirect must be deeplink or loopback:<port>.");

    const now = c.var.deps.now();
    const ghState = randomToken(24);
    const ghVerifier = randomToken(48);
    await c.env.DB.prepare(
      `INSERT INTO auth_pending (id, gh_state, gh_verifier, app_state, app_code_challenge, redirect, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(newId(), ghState, ghVerifier, state, challenge, redirect!, iso(now), iso(addMs(now, PENDING_TTL)))
      .run();

    const url = new URL("https://github.com/login/oauth/authorize");
    url.search = new URLSearchParams({
      client_id: c.env.GITHUB_CLIENT_ID,
      redirect_uri: githubCallbackUrl(c.env),
      scope: "read:user user:email",
      state: ghState,
      code_challenge: await pkceChallenge(ghVerifier),
      code_challenge_method: "S256",
      allow_signup: "true",
    }).toString();
    return c.redirect(url.toString(), 302);
  })

  .get("/github/callback", async (c) => {
    const ghState = c.req.query("state") ?? "";
    const now = c.var.deps.now();
    const pending = await c.env.DB.prepare("SELECT * FROM auth_pending WHERE gh_state = ?")
      .bind(ghState)
      .first<{ id: string; gh_verifier: string; app_state: string; app_code_challenge: string; redirect: string; expires_at: string }>();
    if (!pending) throw fail(400, "BAD_REQUEST", "This sign-in link is no longer valid. Start again from Quire.");
    await c.env.DB.prepare("DELETE FROM auth_pending WHERE id = ?").bind(pending.id).run();
    if (pending.expires_at <= iso(now)) throw fail(400, "BAD_REQUEST", "This sign-in link expired. Start again from Quire.");

    const ghError = c.req.query("error");
    const code = c.req.query("code");
    if (ghError || !code) {
      return c.html(landingPage(callbackTarget(pending.redirect, { error: ghError ?? "access_denied", state: pending.app_state }), false), 200, LANDING_HEADERS);
    }

    const { github } = c.var.deps;
    let ghUser;
    let email: string | null;
    try {
      const token = await github.exchangeCode({ code, codeVerifier: pending.gh_verifier, redirectUri: githubCallbackUrl(c.env) });
      ghUser = await github.getUser(token);
      email = await github.getPrimaryEmail(token);
      // The GitHub token is dropped here; Quire never stores or reuses it.
    } catch (e) {
      console.error("github sign-in failed", e);
      return c.html(landingPage(callbackTarget(pending.redirect, { error: "github_failed", state: pending.app_state }), false), 200, LANDING_HEADERS);
    }

    const existing = await c.env.DB.prepare("SELECT id FROM users WHERE github_id = ?").bind(ghUser.id).first<{ id: string }>();
    const userId = existing?.id ?? newId();
    if (existing) {
      // Signing in again within the grace period cancels a pending deletion.
      await c.env.DB.prepare(
        "UPDATE users SET github_login = ?, avatar_url = ?, email = ?, github_created_at = COALESCE(?, github_created_at), delete_requested_at = NULL WHERE id = ?",
      )
        .bind(ghUser.login, ghUser.avatarUrl, email, ghUser.createdAt, userId)
        .run();
    } else {
      await c.env.DB.prepare(
        "INSERT INTO users (id, github_id, github_login, github_created_at, avatar_url, email, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
        .bind(userId, ghUser.id, ghUser.login, ghUser.createdAt, ghUser.avatarUrl, email, iso(now))
        .run();
    }

    const loginCode = randomToken(32);
    await c.env.DB.prepare("INSERT INTO login_codes (code_hash, user_id, app_code_challenge, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await sha256Hex(loginCode), userId, pending.app_code_challenge, iso(addMs(now, LOGIN_CODE_TTL)))
      .run();

    return c.html(landingPage(callbackTarget(pending.redirect, { code: loginCode, state: pending.app_state }), true), 200, LANDING_HEADERS);
  })

  .post("/exchange", async (c) => {
    await limit(c.env.AUTH_LIMIT, `exchange:${clientIp(c.req.raw)}`);
    const body = await c.req.json<Partial<ExchangeRequest>>().catch(() => ({}) as Partial<ExchangeRequest>);
    if (typeof body.code !== "string" || typeof body.codeVerifier !== "string") {
      throw fail(400, "BAD_REQUEST", "code and codeVerifier are required.");
    }
    const now = c.var.deps.now();
    const codeHash = await sha256Hex(body.code);
    const row = await c.env.DB.prepare("SELECT * FROM login_codes WHERE code_hash = ?")
      .bind(codeHash)
      .first<{ user_id: string; app_code_challenge: string; expires_at: string; used_at: string | null }>();
    const invalid = () => fail(400, "LOGIN_CODE_INVALID", "This sign-in has expired. Sign in again.");
    if (!row || row.used_at || row.expires_at <= iso(now)) throw invalid();
    // Mark used before anything else so a code works at most once, even if the verifier is wrong.
    const used = await c.env.DB.prepare("UPDATE login_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL")
      .bind(iso(now), codeHash)
      .run();
    if (used.meta.changes !== 1) throw invalid();
    if (!timingSafeEqual(await pkceChallenge(body.codeVerifier), row.app_code_challenge)) throw invalid();

    const user = await getUser(c.env.DB, row.user_id);
    if (!user) throw invalid();

    const deviceId = newId();
    const { pair, refreshHash } = await issueTokens(c.env, user.id, deviceId, now);
    const d = body.device ?? ({} as Partial<ExchangeRequest["device"]>);
    await c.env.DB.prepare(
      `INSERT INTO devices (id, user_id, name, platform, app_version, created_at, last_seen_at, refresh_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(deviceId, user.id, clip(d.name, 80, "Mac"), clip(d.platform, 40, "macos"), clip(d.appVersion, 40, "unknown"), iso(now), iso(now), refreshHash)
      .run();

    const res: ExchangeResponse = { ...pair, deviceId, user: await profileOf(c.env.DB, user) };
    return c.json(res);
  })

  .post("/refresh", async (c) => {
    await limit(c.env.AUTH_LIMIT, `refresh:${clientIp(c.req.raw)}`);
    const body = await c.req.json<Partial<RefreshRequest>>().catch(() => ({}) as Partial<RefreshRequest>);
    const token = body.refreshToken;
    const deviceId = typeof token === "string" ? token.split(".")[0] : undefined;
    if (!token || !deviceId) throw fail(401, "UNAUTHORIZED", "Sign in again.");
    const device = await c.env.DB.prepare("SELECT * FROM devices WHERE id = ?")
      .bind(deviceId)
      .first<{ id: string; user_id: string; refresh_hash: string; refresh_prev_hash: string | null; revoked_at: string | null }>();
    if (!device || device.revoked_at) throw fail(401, "DEVICE_REVOKED", "This Mac was signed out. Sign in again.");

    const now = c.var.deps.now();
    const presented = await sha256Hex(token);
    if (device.refresh_prev_hash && timingSafeEqual(presented, device.refresh_prev_hash)) {
      // A rotated-away token came back: someone else holds a copy. Kill the whole device session.
      await c.env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE id = ?").bind(iso(now), device.id).run();
      throw fail(401, "TOKEN_REUSED", "This sign-in was used from somewhere else and has been ended. Sign in again.");
    }
    if (!timingSafeEqual(presented, device.refresh_hash)) throw fail(401, "UNAUTHORIZED", "Sign in again.");

    const { pair, refreshHash } = await issueTokens(c.env, device.user_id, device.id, now);
    const updated = await c.env.DB.prepare(
      "UPDATE devices SET refresh_prev_hash = refresh_hash, refresh_hash = ?, last_seen_at = ? WHERE id = ? AND refresh_hash = ?",
    )
      .bind(refreshHash, iso(now), device.id, device.refresh_hash)
      .run();
    if (updated.meta.changes !== 1) throw fail(401, "UNAUTHORIZED", "Sign in again.");
    const res: RefreshResponse = pair;
    return c.json(res);
  });

/** Bearer access token → c.var.userId / deviceId. Rejects revoked devices immediately. */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) throw fail(401, "UNAUTHORIZED", "Sign in to continue.");
  const now = c.var.deps.now();
  const result = await verifyAccessToken(c.env.JWT_PRIVATE_JWK, token, Math.floor(now.getTime() / 1000));
  if (!result.ok) {
    throw result.reason === "expired" ? fail(401, "TOKEN_EXPIRED", "Access token expired.") : fail(401, "UNAUTHORIZED", "Sign in to continue.");
  }
  const device = await c.env.DB.prepare("SELECT revoked_at, last_seen_at FROM devices WHERE id = ? AND user_id = ?")
    .bind(result.claims.did, result.claims.sub)
    .first<{ revoked_at: string | null; last_seen_at: string }>();
  if (!device || device.revoked_at) throw fail(401, "DEVICE_REVOKED", "This Mac was signed out. Sign in again.");
  if (device.last_seen_at < iso(addMs(now, -HOUR))) {
    await c.env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(iso(now), result.claims.did).run();
  }
  await limit(c.env.API_LIMIT, `user:${result.claims.sub}`);
  c.set("userId", result.claims.sub);
  c.set("deviceId", result.claims.did);
  await next();
};

export async function loadUser(db: D1Database, id: string): Promise<UserRow> {
  const u = await getUser(db, id);
  if (!u) throw fail(401, "UNAUTHORIZED", "Sign in to continue.");
  return u;
}

export const sessionRoutes = new Hono<AppEnv>()
  .post("/logout", async (c) => {
    await c.env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE id = ?").bind(iso(c.var.deps.now()), c.var.deviceId).run();
    return c.body(null, 204);
  });

export const deviceRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const { results } = await c.env.DB.prepare(
      "SELECT id, name, platform, app_version, created_at, last_seen_at FROM devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_seen_at DESC",
    )
      .bind(c.var.userId)
      .all<{ id: string; name: string; platform: string; app_version: string; created_at: string; last_seen_at: string }>();
    const devices: DeviceRecord[] = results.map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      appVersion: d.app_version,
      createdAt: d.created_at,
      lastSeenAt: d.last_seen_at,
      current: d.id === c.var.deviceId,
    }));
    return c.json({ devices });
  })
  .put("/self/cursor", async (c) => {
    const body = await c.req.json<{ seq?: unknown }>().catch(() => ({}) as { seq?: unknown });
    if (typeof body.seq !== "number" || !Number.isInteger(body.seq) || body.seq < 0) throw fail(400, "BAD_REQUEST", "seq must be a non-negative integer.");
    // Cursors only move forward.
    await c.env.DB.prepare("UPDATE devices SET mail_cursor = MAX(mail_cursor, ?) WHERE id = ?").bind(body.seq, c.var.deviceId).run();
    return c.body(null, 204);
  })
  .delete("/:id", async (c) => {
    const r = await c.env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
      .bind(iso(c.var.deps.now()), c.req.param("id"), c.var.userId)
      .run();
    if (r.meta.changes !== 1) throw fail(404, "NOT_FOUND", "No such device.");
    return c.body(null, 204);
  });
