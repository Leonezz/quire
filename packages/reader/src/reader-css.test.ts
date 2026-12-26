import { describe, expect, it } from "vitest";
import entry from "./reader.css?raw";
import css from "./plan/plan.css?raw";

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
