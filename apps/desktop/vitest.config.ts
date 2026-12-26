import { defineConfig } from "vitest/config";
import { resolve } from "node:path";
import { playwright } from "@vitest/browser-playwright";
import tailwindcss from "@tailwindcss/vite";

// Normalizer tests run in Node against the workspace sources. Renderer tests declare
// `// @vitest-environment jsdom` per file and render with React Testing Library (see src/renderer/test-setup.ts).
export default defineConfig({
  resolve: { alias: [
    { find: /^@read\/normalize$/, replacement: resolve(__dirname, "../../packages/normalize/src/index.ts") },
    { find: /^@read\/normalize\/contract$/, replacement: resolve(__dirname, "../../packages/normalize/src/contract.ts") },
    { find: /^@read\/ui$/, replacement: resolve(__dirname, "../../packages/ui/src/index.ts") },
    { find: /^@read\/core$/, replacement: resolve(__dirname, "../../packages/core/src/index.ts") },
    { find: /^@read\/reader$/, replacement: resolve(__dirname, "../../packages/reader/src/index.ts") },
    { find: /^@read\/reader-pdf$/, replacement: resolve(__dirname, "../../packages/reader-pdf/src/index.ts") },
  ] },
  esbuild: { jsx: "automatic" },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "desktop",
          environment: "node",
          include: ["src/normalizer/**/*.test.ts", "src/shared/**/*.test.ts", "src/renderer/src/**/*.test.{ts,tsx}", "src/artifact-kit/**/*.test.{ts,tsx}"],
          setupFiles: ["src/renderer/test-setup.ts"],
        },
      },
      {
        extends: true,
        plugins: [tailwindcss()],
        optimizeDeps: { include: ["react/jsx-dev-runtime", "react/jsx-runtime", "@testing-library/react"] },
        test: {
          name: "reader-layout",
          include: ["src/renderer/src/**/*.browser.tsx"],
          browser: { enabled: true, headless: true, provider: playwright(), instances: [{ browser: "chromium" }] },
        },
      },
    ],
  },
});
