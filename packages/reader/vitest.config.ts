import { defineConfig } from "vitest/config";

// Keep the reader styles available to contract tests that inspect them via `?raw`.
export default defineConfig({ test: { css: { include: [/(?:reader|plan)\.css/u] }, environment: "jsdom", globals: true, include: ["src/**/*.test.ts", "src/**/*.test.tsx"] } });
