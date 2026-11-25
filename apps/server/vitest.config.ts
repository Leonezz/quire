import { generateKeyPairSync, randomBytes } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("migrations");
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            GITHUB_CLIENT_ID: "test-client",
            GITHUB_CLIENT_SECRET: "test-secret",
            JWT_PRIVATE_JWK: JSON.stringify(jwk),
            MAIL_MASTER_KEY: randomBytes(32).toString("base64"),
          },
          ratelimits: {
            AUTH_LIMIT: { namespace_id: "9001", simple: { limit: 100_000, period: 60 } },
            API_LIMIT: { namespace_id: "9002", simple: { limit: 100_000, period: 60 } },
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
