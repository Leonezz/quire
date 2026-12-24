import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig(({ command }) => ({
  base: "./",
  // The desktop renderer normally gets the automatic JSX runtime from its React plugin.
  esbuild: { jsx: "automatic" },
  build: {
    rollupOptions: {
      input: ["index.html", "rss-reader-mac/index.html", "pdf-reader-mac/index.html"],
      output: { manualChunks: { react: ["react", "react-dom/client"] } },
    },
  },
  plugins: [tailwindcss(), {
    name: "quire-landing-assets",
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        // Vite bundles workspace images directly, but the dev server needs filesystem URLs.
        if (command === "serve") {
          return html.replaceAll(/"(\.\.\/[^"]+\.png)"/g, (_, path) => `"/@fs/${resolve(dirname(ctx.filename), path)}"`);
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
