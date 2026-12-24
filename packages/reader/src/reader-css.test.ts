import { describe, expect, it } from "vitest";

import css from "./reader.css?raw";

// jsdom does not paint ::marker, so the rule is read as text.
describe("reader.css", () => {
  it("keeps linked headings underlined in the link color at the heading weight", () => {
    expect(css).toContain(".reader-body a { color: var(--accent-text); text-decoration: underline;");
    expect(css).toContain(`.reader-body :is(h1, h2, h3, h4, h5, h6) a {
  font-weight: inherit;
  text-decoration-color: currentColor;
}`);
  });

  it("draws list numbers and bullets in the secondary label tone, which stays readable (hillelwayne, regehr)", () => {
    expect(css).toMatch(/\.reader-body li::marker \{ color: var\(--label-2\); \}/u);
  });

  it("keeps strong text inside headings at the heading weight", () => {
    expect(css).toContain(".reader-body :is(h1, h2, h3, h4, h5, h6) strong { font-weight: inherit; }");
  });

  it("reserves room for multi-digit ordered list markers and excludes lists and footnotes from content-visibility paint containment", () => {
    expect(css).toContain(".reader-body ol { list-style: decimal outside; padding-inline-start: 2.25em; }");
    expect(css).toMatch(/\.reader-body \.reader-footnotes ol \{\s*padding-inline-start:2\.25em;/u);
    const cvBlock = css.match(/content-visibility:\s*auto;/u);
    expect(cvBlock).not.toBeNull();
    const cvRule = css.slice(Math.max(0, cvBlock!.index! - 800), cvBlock!.index! + 80);
    expect(cvRule).toContain("):not(:focus-within, ol, ul) {");
    expect(cvRule).not.toContain(".reader-document > .reader-footnotes");
  });

  it("relaxes heading text-wrap during active window resize", () => {
    expect(css).toContain('html[data-resizing="true"] .reader-body :is(h1, h2, h3, h4, h5, h6) {');
    expect(css).toContain("text-wrap: wrap;");
  });

  it("sizes and contains evicted math placeholders without forcing block display widths", () => {
    expect(css).toMatch(/\.reader-body \.reader-math\[data-reader-math-status="evicted"\] \{\s*box-sizing:border-box;\s*contain:layout style paint;\s*\}/u);
    expect(css).toMatch(/\.reader-body \.reader-math\[data-reader-math-status="evicted"\]\s+\.reader-math-render-host \{\s*display:none;\s*\}/u);
    expect(css).toMatch(/\.reader-body \.reader-math-inline\[data-reader-math-status="evicted"\] \{\s*width:var\(--reader-math-evicted-w, auto\);\s*height:var\(--reader-math-evicted-h, 1em\);\s*\}/u);
    expect(css).toMatch(/\.reader-body \.reader-math-display\[data-reader-math-status="evicted"\] \{\s*height:var\(--reader-math-evicted-h, 2\.2em\);\s*\}/u);
    expect(css).toMatch(/\.reader-body :is\(th, td\) \.reader-math-display\[data-reader-math-status="evicted"\] \{\s*width:var\(--reader-math-evicted-w, auto\);\s*\}/u);
  });
});
