# @read/server

Quire's account and newsletter-mail service on Cloudflare Workers. Design: [`docs/design/accounts-and-email.md`](../../docs/design/accounts-and-email.md).

One Worker, three entry points:

| Entry | What it does |
|---|---|
| `fetch` | HTTP API at `api.quire.zhuwenq.cc`: GitHub sign-in, tokens, devices, addresses, mail pull, senders |
| `email` | Inbound mail for `*@quire.zhuwenq.cc` (one Email Routing rule per primary address). Kept thin: headers only, body sealed with AES-GCM into R2 |
| `scheduled` | Hourly: purge mail after 30 days, retire rotated primaries, hard-delete accounts after the 7-day grace |

## Develop

```bash
pnpm --filter @read/server test        # vitest inside workerd (Miniflare), D1 + R2 in memory
pnpm --filter @read/server typecheck
pnpm --filter @read/server types       # regenerate worker-configuration.d.ts after editing wrangler.jsonc
```

Local dev server: create `apps/server/.dev.vars` with the secrets below, then `pnpm --filter @read/server db:migrate:local && pnpm --filter @read/server dev`. Without `CF_API_TOKEN` / `CF_ZONE_ID` the routing client is a no-op.

## First deploy (one time)

1. **GitHub OAuth App** (Settings › Developer settings › OAuth Apps): callback URL `https://api.quire.zhuwenq.cc/v1/auth/github/callback`.
2. **Resources**
   ```bash
   npx wrangler d1 create quire            # put the id into wrangler.jsonc → d1_databases[0].database_id
   npx wrangler r2 bucket create quire-mail
   npx wrangler r2 bucket lifecycle add quire-mail expire-35d --expire-days 35   # backstop for the 30-day purge
   pnpm --filter @read/server db:migrate:remote
   ```
3. **Secrets**
   ```bash
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   node -e "const {generateKeyPairSync}=require('crypto');console.log(JSON.stringify(generateKeyPairSync('ed25519').privateKey.export({format:'jwk'})))" | npx wrangler secret put JWT_PRIVATE_JWK
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put MAIL_MASTER_KEY
   npx wrangler secret put CF_API_TOKEN     # token scoped to zhuwenq.cc: Zone › Email Routing Rules › Edit
   ```
   Add `"CF_ZONE_ID": "<zhuwenq.cc zone id>"` to `vars`.
4. **Email Routing**: Dashboard › zhuwenq.cc › Email › Email Routing › Settings › Subdomains: add `quire.zhuwenq.cc`; enable **Subaddressing**. Do not add a catch-all (not supported on subdomains) and do not add `addresses` to `wrangler.jsonc` (Wrangler would delete the API-managed rules).
5. `pnpm --filter @read/server deploy`

## Step 0 checks before opening it up

- Create a primary via the API, send to `<primary>+test@quire.zhuwenq.cc`, confirm it lands with `plusTag = "test"`; send to an unknown address and confirm it bounces.
- Forward 20 real newsletters (2–3 over 2 MB) and read `cpuTime` for `email` invocations in Workers Logs. p99 < 5 ms → stay on Free; otherwise move to Workers Paid.
- Deploy a throwaway Worker that burns CPU in `email()` and note whether the sender sees a 4xx or 5xx.
