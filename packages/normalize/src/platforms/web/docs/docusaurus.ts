import {
  compileDeclarativeRecipe,
  mapCalloutClassToKind,
  metaValue,
  replaceWithCalloutBlockquote,
} from "../../recipe-compiler";

/**
 * Docusaurus v2 / v3 / v4 (`article .theme-doc-markdown`, `.theme-admonition`):
 * powers React, React Native, TypeScript-ESLint, Jest, Tauri v1, Redux, and Meta OSS docs.
 */
export const docusaurusAdapter = compileDeclarativeRecipe({
  key: "docusaurus",
  version: "1",
  match: ({ document }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    const htmlClass = document.documentElement?.getAttribute("class") ?? "";
    return (
      /^Docusaurus\b/iu.test(gen) ||
      /\bdocs-doc-page\b|\bdocs-version-/u.test(htmlClass) ||
      document.querySelector("article .theme-doc-markdown") !== null
    );
  },
  rootSelectors: [
    "article .theme-doc-markdown",
    "[class*='docItemContainer'] article .markdown",
    "main article",
  ],
  metadataSelectors: {
    title: ["article header h1", "article .theme-doc-markdown h1", "article h1"],
    publishedAt: [".theme-last-updated time[datetime]", "footer time[datetime]"],
  },
  removeSelectors: [
    ".hash-link",
    ".theme-doc-breadcrumbs",
    ".theme-doc-toc-mobile",
    ".theme-doc-toc-desktop",
    ".theme-doc-version-banner",
    ".theme-doc-footer",
    ".pagination-nav",
    "button",
  ],
  transform(root, doc) {
    for (const adm of Array.from(
      root.querySelectorAll(".theme-admonition, [class*='admonition_']"),
    )) {
      const kind = mapCalloutClassToKind(adm.getAttribute("class") ?? "");
      const heading = adm.querySelector("[class*='admonitionHeading']");
      heading?.querySelectorAll("svg, [class*='admonitionIcon']").forEach((s) => s.remove());
      const content = adm.querySelector("[class*='admonitionContent']");
      replaceWithCalloutBlockquote(doc, adm, kind, heading, content);
    }
  },
  skipTailPrune: true,
});
