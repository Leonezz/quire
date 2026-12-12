import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";

const pkg = JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8")) as { version: string };
const outDir = resolve(__dirname, "out/renderer");

// PDF.js requests image decoders, font programs and character maps by their original names.
const pdfRoot = resolve(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"), "..");
const pdfAssets = [
  ...readdirSync(resolve(pdfRoot, "wasm")).filter((name) => /^(?:LICENSE_|jbig2[._]|openjpeg[._]|qcms_bg\.)/.test(name)).map((name) => `wasm/${name}`),
  ...["standard_fonts", "cmaps"].flatMap((dir) => readdirSync(resolve(pdfRoot, dir)).map((name) => `${dir}/${name}`)),
];

const workspace = [
  { find: /^@read\/ui$/, replacement: resolve(__dirname, "../../packages/ui/src/index.ts") },
  { find: /^@read\/core$/, replacement: resolve(__dirname, "../../packages/core/src/index.ts") },
  { find: /^@read\/reader$/, replacement: resolve(__dirname, "../../packages/reader/src/index.ts") },
  { find: /^@read\/reader-pdf$/, replacement: resolve(__dirname, "../../packages/reader-pdf/src/index.ts") },
  { find: /^@read\/normalize$/, replacement: resolve(__dirname, "../../packages/normalize/src/index.ts") },
  { find: /^@read\/normalize\/contract$/, replacement: resolve(__dirname, "../../packages/normalize/src/contract.ts") },
];

export default defineConfig({
  root: resolve(__dirname, "src/renderer"),
  clearScreen: false,
  define: {
    __QUIRE_VERSION__: JSON.stringify(pkg.version),
  },
  resolve: { alias: workspace },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "pdfjs-resources",
      configureServer(server) {
        server.middlewares.use("/pdfjs", (req, res, next) => {
          const name = req.url?.slice(1);
          if (!name || !pdfAssets.includes(name)) return next();
          res.setHeader("Content-Type", name.endsWith(".wasm") ? "application/wasm" : name.endsWith(".js") ? "text/javascript" : "application/octet-stream");
          res.end(readFileSync(resolve(pdfRoot, name)));
        });
      },
      generateBundle() {
        for (const name of pdfAssets) {
          this.emitFile({ type: "asset", fileName: `pdfjs/${name}`, source: readFileSync(resolve(pdfRoot, name)) });
        }
      },
    },
    {
      name: "strip-dev-corpus-from-bundle",
      closeBundle() {
        rmSync(resolve(outDir, "dev"), { recursive: true, force: true });
      },
    },
  ],
  worker: {
    format: "es",
  },
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: resolve(__dirname, "out/renderer"),
    emptyOutDir: true,
    target: "safari17",
  },
});
