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
});
