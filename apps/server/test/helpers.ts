import type { ExchangeResponse } from "@read/protocol";
import { env as testEnv } from "cloudflare:test";
import type { Bindings, Deps, GitHubUser } from "../src/env";
import { pkceChallenge, randomToken } from "../src/lib/crypto";
import { createApp } from "../src/index";
import type { InboundMessage, InboundOutcome } from "../src/inbound";

export const env = testEnv as unknown as Bindings;

export class Clock {
  constructor(public t = new Date("2026-12-01T00:00:00Z")) {}
  now = () => this.t;
  advance(ms: number) {
    this.t = new Date(this.t.getTime() + ms);
  }
}

export interface FakeWorld {
  deps: Deps;
  clock: Clock;
  rules: Map<string, string>;
  githubUser: GitHubUser;
  oneClickCalls: string[];
  app: ReturnType<typeof createApp>;
  request: (path: string, init?: RequestInit, envOverride?: Partial<Bindings>) => Promise<Response>;
}

let ghSeq = 1000;

export function world(): FakeWorld {
  const clock = new Clock();
  const rules = new Map<string, string>();
  const oneClickCalls: string[] = [];
  const w: FakeWorld = {
    clock,
    rules,
    oneClickCalls,
    githubUser: { id: ++ghSeq, login: `reader${ghSeq}`, avatarUrl: null, createdAt: "2020-01-01T00:00:00Z" },
    deps: undefined as unknown as Deps,
    app: undefined as unknown as ReturnType<typeof createApp>,
    request: undefined as unknown as FakeWorld["request"],
  };
  w.deps = {
    now: clock.now,
    github: {
      exchangeCode: async ({ code }) => {
        if (code !== "gh-code") throw new Error("bad code");
        return "gh-token";
      },
      getUser: async () => w.githubUser,
      getPrimaryEmail: async () => `${w.githubUser.login}@example.com`,
    },
    routing: {
      configured: true,
      createRule: async (address) => {
        const id = `rule-${rules.size + 1}-${address}`;
        rules.set(id, address);
        return id;
      },
      deleteRule: async (id) => {
        rules.delete(id);
      },
    },
    fetch: (async (input: RequestInfo | URL) => {
      oneClickCalls.push(String(input));
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
  };
  w.app = createApp(() => w.deps);
  w.request = (path, init, envOverride) => Promise.resolve(w.app.request(path, init, { ...env, ...envOverride }));
  return w;
}

export function newGithubUser(w: FakeWorld, createdAt = "2020-01-01T00:00:00Z") {
  ghSeq += 1;
  w.githubUser = { id: ghSeq, login: `reader${ghSeq}`, avatarUrl: null, createdAt };
}

/** Runs start → GitHub callback → returns the app-facing code and state from the landing page. */
export async function authorize(w: FakeWorld, redirect = "deeplink") {
  const verifier = randomToken(48);
  const state = randomToken(16);
  const start = await w.request(
    `/v1/auth/github/start?${new URLSearchParams({ state, code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256", redirect })}`,
  );
  if (start.status !== 302) throw new Error(`start: ${start.status} ${await start.text()}`);
  const gh = new URL(start.headers.get("location")!);
  const cb = await w.request(`/v1/auth/github/callback?code=gh-code&state=${gh.searchParams.get("state")}`);
  const html = await cb.text();
  const href = /<a href="([^"]+)"/.exec(html)![1]!.replace(/&amp;/g, "&");
  const target = new URL(href);
  return { verifier, state, target, code: target.searchParams.get("code"), returnedState: target.searchParams.get("state"), gh };
}

export async function signIn(w: FakeWorld): Promise<ExchangeResponse> {
  const { verifier, code } = await authorize(w);
  const res = await w.request("/v1/auth/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, codeVerifier: verifier, device: { name: "Test Mac", platform: "macos", appVersion: "0.3.0" } }),
  });
  if (res.status !== 200) throw new Error(`exchange: ${res.status} ${await res.text()}`);
  return res.json();
}

export const bearer = (token: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${token}`, ...extra });

export async function api<T = unknown>(w: FakeWorld, token: string, method: string, path: string, body?: unknown, envOverride?: Partial<Bindings>) {
  const res = await w.request(
    path,
    {
      method,
      headers: bearer(token, body === undefined ? {} : { "content-type": "application/json" }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    envOverride,
  );
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

export function inbound(to: string, raw: string, headers: Record<string, string> = {}): InboundMessage & { rejected: string | null } {
  const bytes = new TextEncoder().encode(raw);
  const msg = {
    from: headers["from"] ?? "news@example.com",
    to,
    headers: new Headers(headers),
    raw: new Response(bytes).body!,
    rawSize: bytes.byteLength,
    rejected: null as string | null,
    setReject(reason: string) {
      msg.rejected = reason;
    },
  };
  return msg;
}

export type { InboundOutcome };
