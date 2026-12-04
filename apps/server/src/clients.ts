import type { Bindings, GitHubClient, GitHubUser, RoutingClient } from "./env";

const UA = "quire-server";

export function githubClient(env: Bindings, f: typeof fetch = fetch): GitHubClient {
  return {
    async exchangeCode({ code, codeVerifier, redirectUri }) {
      const res = await f("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "user-agent": UA },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
          code_verifier: codeVerifier,
          redirect_uri: redirectUri,
        }),
      });
      const body = (await res.json()) as { access_token?: string; error?: string; error_description?: string };
      if (!res.ok || !body.access_token) {
        throw new Error(`GitHub token exchange failed: ${body.error ?? res.status} ${body.error_description ?? ""}`.trim());
      }
      return body.access_token;
    },
    async getUser(token) {
      const res = await f("https://api.github.com/user", {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": UA },
      });
      if (!res.ok) throw new Error(`GitHub /user failed: ${res.status}`);
      const u = (await res.json()) as { id: number; login: string; avatar_url?: string; created_at?: string };
      return { id: u.id, login: u.login, avatarUrl: u.avatar_url ?? null, createdAt: u.created_at ?? null } satisfies GitHubUser;
    },
    async getPrimaryEmail(token) {
      const res = await f("https://api.github.com/user/emails", {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": UA },
      });
      if (!res.ok) return null;
      const list = (await res.json()) as { email: string; primary: boolean; verified: boolean }[];
      return list.find((e) => e.primary && e.verified)?.email ?? null;
    },
  };
}

/** Cloudflare Email Routing rules API. Without CF_API_TOKEN / CF_ZONE_ID it is a no-op (local dev). */
export function routingClient(env: Bindings, f: typeof fetch = fetch): RoutingClient {
  const token = env.CF_API_TOKEN;
  const zone = env.CF_ZONE_ID;
  if (!token || !zone) {
    return { configured: false, createRule: async () => null, deleteRule: async () => {} };
  }
  const base = `https://api.cloudflare.com/client/v4/zones/${zone}/email/routing/rules`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  return {
    configured: true,
    async createRule(address) {
      const res = await f(base, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: `quire ${address}`,
          enabled: true,
          matchers: [{ type: "literal", field: "to", value: address }],
          actions: [{ type: "worker", value: [env.WORKER_NAME] }],
        }),
      });
      const body = (await res.json()) as { success: boolean; result?: { id?: string; tag?: string }; errors?: unknown };
      const id = body.result?.id ?? body.result?.tag;
      if (!res.ok || !body.success || !id) {
        throw new Error(`Email Routing rule create failed: ${res.status} ${JSON.stringify(body.errors ?? null)}`);
      }
      return id;
    },
    async deleteRule(ruleId) {
      const res = await f(`${base}/${ruleId}`, { method: "DELETE", headers });
      if (!res.ok && res.status !== 404) throw new Error(`Email Routing rule delete failed: ${res.status}`);
    },
  };
}
