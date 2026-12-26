import ts from "typescript";
import { describe, expect, it } from "vitest";
import entry from "./reader.css?raw";
import css from "./plan/plan.css?raw";

function forbiddenImports(file: string, allowed: (id: string) => boolean, source = ts.sys.readFile(file)!) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const errors: string[] = [];
  function visit(node: ts.Node) {
    let spec: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier;
    else if (ts.isExternalModuleReference(node)) spec = node.expression;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) spec = node.argument.literal;
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))) spec = node.arguments[0] ?? node;
    if (spec && (!ts.isStringLiteralLike(spec) || !allowed(spec.text))) {
      const { line } = tree.getLineAndCharacterOfPosition(spec.getStart(tree));
      errors.push(`${file}:${line + 1}: ${spec.getText(tree)}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return errors;
}

describe("ReaderPlan dependency boundary", () => {
  const sources = new Set(ts.sys.readDirectory("src",
    [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"],
    ["**/*.test.*", "**/*.spec.*", "**/*.browser.*", "**/__tests__/**"]));
  const backends = new Set(["react", "react-dom", "@read/content/plan", "katex", "katex/dist/katex.min.css", "@shikijs/core", "@shikijs/engine-javascript"]);
  const resolve = (id: string, file: string) => ts.resolveModuleName(id, file,
    { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true }, ts.sys).resolvedModule?.resolvedFileName;
  const allowedIn = (file: string) => (id: string) => backends.has(id) || /^@shikijs\/(langs|themes)\/[\w-]+$/.test(id)
    || (id.startsWith(".") && sources.has(resolve(id, file) ?? ""));

  it("limits production imports and re-exports to reader sources, the plan and declared backends", () => {
    expect(sources.has("src/index.ts")).toBe(true);
    expect(sources.has("src/plan/ReaderPlanSurface.tsx")).toBe(true);
    expect([...sources].flatMap((file) => forbiddenImports(file, allowedIn(file)))).toEqual([]);
  });

  it("keeps the exported plan schema and its shared fields independent of document semantics", () => {
    const plan = "../content/src/plan.ts";
    expect(resolve("@read/content/plan", "src/index.ts")).toBe(ts.sys.resolvePath(plan));
    expect(forbiddenImports(plan, (id) => id === "zod" || id === "./fields")).toEqual([]);
    expect(forbiddenImports("../content/src/fields.ts", (id) => id === "zod")).toEqual([]);
  });

  it("checks lazy and type imports without treating comments or highlighting grammars as parsers", () => {
    const file = "src/example.ts";
    const source = [
      '// import "@read/content";',
      'import("@shikijs/langs/markdown");',
      'import type { ContentDocument } from "@read/content";',
      'export * from "../../content/src/document";',
      'const parser = () => import("marked");',
      'type Module = typeof import("@read/normalize");',
      'import(backend);',
    ].join("\n");
    expect(forbiddenImports(file, allowedIn(file), source)).toEqual([
      'src/example.ts:3: "@read/content"', 'src/example.ts:4: "../../content/src/document"',
      'src/example.ts:5: "marked"', 'src/example.ts:6: "@read/normalize"', "src/example.ts:7: backend",
    ]);
  });
});

describe("ReaderPlan styles", () => {
  it("routes the app to the plan stylesheet without old content selectors", () => {
    expect(entry.trim()).toBe('@import "./plan/plan.css";');
    expect(css).not.toMatch(/:has\(|:first-child|:only-child|:nth-child|\[href|\[src/);
  });

  it("keeps heading link weight and responsive layout independent from child order", () => {
    expect(css).toContain(":is(a, strong) { font-weight: inherit; text-decoration-color: currentColor;");
    expect(css).toContain('html[data-resizing="true"]');
    expect(css).toContain("text-wrap: wrap;");
    expect(css).toContain("@container (max-width: 560px)");
  });

  it("keeps multi-digit list markers and scrollable regions visible", () => {
    expect(css).toContain("font-variant-numeric: tabular-nums; white-space: nowrap;");
    expect(css).toContain("li::marker { color: var(--label-2); }");
    expect(css).toContain("list-style: decimal outside; padding-inline-start: 2.25em;");
    expect(css).toMatch(/\.reader-document-table \{[^}]*overflow: auto;/u);
    expect(css).not.toContain("content-visibility: auto");
  });

  it("reserves measured space when the math backend releases offscreen content", () => {
    expect(css).toContain('data-reader-math-status="evicted"] { box-sizing: border-box; contain: layout style paint; }');
    expect(css).toContain('data-reader-math-status="evicted"] .reader-math-render-host { display: none; }');
    expect(css).toContain("width: var(--reader-math-evicted-w, auto); height: var(--reader-math-evicted-h, 1em);");
    expect(css).toContain('data-reader-math-status="evicted"] { height: var(--reader-math-evicted-h, 2.2em); }');
  });
});
