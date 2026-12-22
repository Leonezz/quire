import { describe, expect, it } from "vitest";
import { HOUR, MINUTE } from "../src/lib/time";
import { api, authorize, bearer, newGithubUser, signIn, world } from "./helpers";

describe("GitHub sign-in", () => {
  it("redirects to GitHub with the server's own PKCE and returns a one-time code to the deep link", async () => {
    const w = world();
    const { gh, target, returnedState, state, code } = await authorize(w);
    expect(gh.origin + gh.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(gh.searchParams.get("scope")).toBe("read:user user:email");
    expect(gh.searchParams.get("code_challenge_method")).toBe("S256");
    expect(gh.searchParams.get("redirect_uri")).toBe("https://api.quire.zhuwenq.cc/v1/auth/github/callback");
    expect(`${target.protocol}//${target.host}${target.pathname}`).toBe("quire://auth/callback");
    expect(returnedState).toBe(state);
    expect(code).toBeTruthy();
  });

  it("supports the loopback redirect for development builds", async () => {
    const w = world();
    const { target } = await authorize(w, "loopback:53682");
    expect(target.origin + target.pathname).toBe("http://127.0.0.1:53682/callback");
  });

  it("rejects arbitrary redirect targets and missing PKCE", async () => {
    const w = world();
    const bad = await w.request("/v1/auth/github/start?state=aaaaaaaaaaaaaaaaaaaa&code_challenge=x&redirect=https://evil.example");
    expect(bad.status).toBe(400);
    const badRedirect = await w.request(
      `/v1/auth/github/start?state=aaaaaaaaaaaaaaaaaaaa&code_challenge=${"a".repeat(43)}&redirect=${encodeURIComponent("https://evil.example")}`,
    );
    expect(badRedirect.status).toBe(400);
  });

  it("exchanges the code once, and only with the right verifier", async () => {
    const w = world();
    const first = await authorize(w);
    const wrong = await w.request("/v1/auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: first.code, codeVerifier: "x".repeat(64), device: { name: "M", platform: "macos", appVersion: "1" } }),
    });
    expect(wrong.status).toBe(400);
    // The wrong attempt burned the code: an interceptor cannot try again, and neither can the app.
    const retry = await w.request("/v1/auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: first.code, codeVerifier: first.verifier, device: { name: "M", platform: "macos", appVersion: "1" } }),
    });
    expect(retry.status).toBe(400);
    expect((await retry.json<{ error: { code: string } }>()).error.code).toBe("LOGIN_CODE_INVALID");
  });

  it("expires login codes after a minute", async () => {
    const w = world();
    const { code, verifier } = await authorize(w);
    w.clock.advance(2 * MINUTE);
    const res = await w.request("/v1/auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, codeVerifier: verifier }),
    });
    expect(res.status).toBe(400);
  });

  it("keys accounts on the GitHub id, so a renamed login is the same account", async () => {
    const w = world();
    const a = await signIn(w);
    w.githubUser = { ...w.githubUser, login: "renamed" };
    const b = await signIn(w);
    expect(b.user.id).toBe(a.user.id);
    expect(b.user.githubLogin).toBe("renamed");
    expect(b.deviceId).not.toBe(a.deviceId);
    newGithubUser(w);
    const c = await signIn(w);
    expect(c.user.id).not.toBe(a.user.id);
  });

  it("returns the cancellation to the app when the user denies access on GitHub", async () => {
    const w = world();
    const start = await w.request(
      `/v1/auth/github/start?state=${"s".repeat(20)}&code_challenge=${"a".repeat(43)}&code_challenge_method=S256&redirect=deeplink`,
    );
    const gh = new URL(start.headers.get("location")!);
    const cb = await w.request(`/v1/auth/github/callback?error=access_denied&state=${gh.searchParams.get("state")}`);
    expect(cb.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(cb.headers.get("x-frame-options")).toBe("DENY");
    expect(cb.headers.get("x-content-type-options")).toBe("nosniff");
    expect(cb.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await cb.text();
    expect(html).toContain("quire://auth/callback?error=access_denied");
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
  });
});

describe("tokens and devices", () => {
  it("authorizes API calls with the access token and lists the device", async () => {
    const w = world();
    const s = await signIn(w);
    const me = await api<{ githubLogin: string; mailEnabled: boolean }>(w, s.accessToken, "GET", "/v1/me");
    expect(me.status).toBe(200);
    expect(me.body.githubLogin).toBe(w.githubUser.login);
    expect(me.body.mailEnabled).toBe(false);
    const devices = await api<{ devices: { id: string; current: boolean; name: string }[] }>(w, s.accessToken, "GET", "/v1/devices");
    expect(devices.body.devices).toEqual([expect.objectContaining({ id: s.deviceId, current: true, name: "Test Mac" })]);
  });

  it("rejects expired access tokens with TOKEN_EXPIRED", async () => {
    const w = world();
    const s = await signIn(w);
    w.clock.advance(5 * HOUR);
    expect((await api(w, s.accessToken, "GET", "/v1/me")).status).toBe(200);
    w.clock.advance(HOUR + MINUTE);
    const res = await api<{ error: { code: string } }>(w, s.accessToken, "GET", "/v1/me");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("TOKEN_EXPIRED");
  });

  it("keeps the same per-device refresh token across repeated refreshes", async () => {
    const w = world();
    const s = await signIn(w);
    const refresh = (t: string) =>
      w.request("/v1/auth/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: t }) });

    const r1 = await refresh(s.refreshToken);
    expect(r1.status).toBe(200);
    const p1 = await r1.json<{ accessToken: string; refreshToken: string }>();
    expect(p1.refreshToken).toBe(s.refreshToken);
    expect((await api(w, p1.accessToken, "GET", "/v1/me")).status).toBe(200);

    // Repeating with the same refresh token (e.g. retry after a dropped response) succeeds.
    w.clock.advance(2 * HOUR);
    const r2 = await refresh(s.refreshToken);
    expect(r2.status).toBe(200);
    const p2 = await r2.json<{ accessToken: string; refreshToken: string }>();
    expect(p2.refreshToken).toBe(s.refreshToken);
    expect((await api(w, p2.accessToken, "GET", "/v1/me")).status).toBe(200);
  });

  it("rejects a wrong refresh secret without revoking the legitimate device session", async () => {
    const w = world();
    const s = await signIn(w);
    const refresh = (t: string) =>
      w.request("/v1/auth/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: t }) });

    const bad = await refresh(`${s.deviceId}.wrong-secret`);
    expect(bad.status).toBe(401);
    expect((await bad.json<{ error: { code: string } }>()).error.code).toBe("UNAUTHORIZED");

    const ok = await refresh(s.refreshToken);
    expect(ok.status).toBe(200);
    expect((await ok.json<{ refreshToken: string }>()).refreshToken).toBe(s.refreshToken);
  });

  it("rejects refresh after logout or device removal with DEVICE_REVOKED", async () => {
    const w = world();
    const a = await signIn(w);
    const b = await signIn(w);
    const refresh = (t: string) =>
      w.request("/v1/auth/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: t }) });

    expect((await w.request("/v1/auth/logout", { method: "POST", headers: bearer(a.accessToken) })).status).toBe(204);
    const afterLogout = await refresh(a.refreshToken);
    expect(afterLogout.status).toBe(401);
    expect((await afterLogout.json<{ error: { code: string } }>()).error.code).toBe("DEVICE_REVOKED");

    const c = await signIn(w);
    expect((await w.request(`/v1/devices/${b.deviceId}`, { method: "DELETE", headers: bearer(c.accessToken) })).status).toBe(204);
    const afterRemove = await refresh(b.refreshToken);
    expect(afterRemove.status).toBe(401);
    expect((await afterRemove.json<{ error: { code: string } }>()).error.code).toBe("DEVICE_REVOKED");
  });

  it("removing a device signs it out immediately", async () => {
    const w = world();
    const a = await signIn(w);
    const b = await signIn(w);
    const del = await w.request(`/v1/devices/${b.deviceId}`, { method: "DELETE", headers: bearer(a.accessToken) });
    expect(del.status).toBe(204);
    const res = await api<{ error: { code: string } }>(w, b.accessToken, "GET", "/v1/me");
    expect(res.body.error.code).toBe("DEVICE_REVOKED");
    expect((await api(w, a.accessToken, "GET", "/v1/me")).status).toBe(200);
  });

  it("logout revokes only the current device", async () => {
    const w = world();
    const s = await signIn(w);
    expect((await w.request("/v1/auth/logout", { method: "POST", headers: bearer(s.accessToken) })).status).toBe(204);
    expect((await api(w, s.accessToken, "GET", "/v1/me")).status).toBe(401);
  });

  it("account deletion signs out every device; signing in again within the grace period restores it", async () => {
    const w = world();
    const a = await signIn(w);
    const del = await api<{ graceDays: number }>(w, a.accessToken, "DELETE", "/v1/me");
    expect(del.body.graceDays).toBe(7);
    expect((await api(w, a.accessToken, "GET", "/v1/me")).status).toBe(401);
    const again = await signIn(w);
    expect(again.user.id).toBe(a.user.id);
    expect(again.user.deleteRequestedAt).toBeNull();
  });
});
