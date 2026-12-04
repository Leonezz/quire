// Bindings and injectable dependencies.

export interface Bindings {
  DB: D1Database;
  MAIL: R2Bucket;
  AUTH_LIMIT?: RateLimit;
  API_LIMIT?: RateLimit;

  PUBLIC_URL: string;
  MAIL_DOMAIN: string;
  WORKER_NAME: string;
  ROUTING_RULE_BUDGET: string;
  /** "cloudflare" (default) or "none" for local dev without routing rules. */
  ROUTING_MODE?: string;
  CF_ZONE_ID?: string;

  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  /** Ed25519 private key as a JWK JSON string. */
  JWT_PRIVATE_JWK: string;
  /** 32 random bytes, base64. */
  MAIL_MASTER_KEY: string;
  CF_API_TOKEN?: string;
}

export interface GitHubUser {
  id: number;
  login: string;
  avatarUrl: string | null;
  createdAt: string | null;
}

export interface GitHubClient {
  /** Exchanges an authorization code for an access token (needs the client secret). */
  exchangeCode(args: { code: string; codeVerifier: string; redirectUri: string }): Promise<string>;
  getUser(token: string): Promise<GitHubUser>;
  /** Verified primary email, or null when the user hides it / has none verified. */
  getPrimaryEmail(token: string): Promise<string | null>;
}

export interface RoutingClient {
  /** False when no API token / zone is configured: primaries cannot receive mail, so allocation must refuse. */
  readonly configured: boolean;
  /** Creates a literal "address → this Worker" rule; returns the rule id (null when routing is not managed, e.g. local dev). */
  createRule(address: string): Promise<string | null>;
  deleteRule(ruleId: string): Promise<void>;
}

export interface Deps {
  github: GitHubClient;
  routing: RoutingClient;
  now: () => Date;
  /** Outbound fetch for RFC 8058 one-click unsubscribe. */
  fetch: typeof fetch;
}

export type AppEnv = {
  Bindings: Bindings;
  Variables: {
    deps: Deps;
    userId: string;
    deviceId: string;
  };
};
