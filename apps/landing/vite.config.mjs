import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

// Pin the published binaries independently of any unreleased desktop changes.
const release = "0.2.0-alpha.19";

export default defineConfig(({ command }) => ({
  base: "./",
  // The desktop renderer normally gets the automatic JSX runtime from its React plugin.
  esbuild: { jsx: "automatic" },
  build: {
    rollupOptions: { output: { manualChunks: { react: ["react", "react-dom/client"] } } },
  },
  plugins: [tailwindcss(), {
    name: "quire-landing-assets",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        html = html.replaceAll("%RELEASE%", release);
        // Vite bundles workspace images directly, but the dev server needs filesystem URLs.
        if (command === "serve") {
          return html.replaceAll(/"(\.\.\/[^"]+\.png)"/g, (_, path) => `"/@fs/${resolve(path)}"`);
        }
        return html;
      },
    },
    generateBundle() {
      for (const font of ["dm-sans", "newsreader"]) {
        const source = readFileSync(new URL(import.meta.resolve(`@fontsource-variable/${font}/LICENSE`)));
        this.emitFile({ type: "asset", fileName: `assets/${font}-license.txt`, source });
      }
    },
  }],
}));
