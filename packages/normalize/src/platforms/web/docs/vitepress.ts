import {
  compileDeclarativeRecipe,
  mapCalloutClassToKind,
  metaValue,
  replaceWithCalloutBlockquote,
} from "../../recipe-compiler";

/**
 * VitePress & VuePress (`.vp-doc`, `.custom-block`, Shiki `div[class*='language-']`):
 * powers Vite, Vue, Vitest, Rollup, Pinia, VueUse, and Hono ecosystems.
 */
export const vitepressAdapter = compileDeclarativeRecipe({
  key: "vitepress",
  version: "1",
  match: ({ document }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    return (
      /^(?:VitePress|VuePress)\b/iu.test(gen) ||
      document.querySelector("#VPContent .vp-doc, main .vp-doc, .theme-default-content") !== null
    );
  },
  rootSelectors: [".vp-doc > div", ".vp-doc", ".theme-default-content"],
  metadataSelectors: {
    title: [".vp-doc h1", ".theme-default-content h1"],
    publishedAt: [".VPLastUpdated time[datetime]", ".last-updated time[datetime]"],
  },
  removeSelectors: [
    ".header-anchor",
    "button.copy",
    ".VPDocFooter",
    ".prev-next",
    ".edit-link",
    ".table-of-contents",
  ],
  transform(root, doc) {
    // Propagate language class from VitePress `div.language-<lang>` wrapper onto `<pre><code>` and strip `span.lang`.
    for (const codeWrap of Array.from(root.querySelectorAll("div[class*='language-']"))) {
      const cls = codeWrap.getAttribute("class") ?? "";
      const langMatch = /\blanguage-([a-z0-9_+-]+)\b/iu.exec(cls);
      const lang = langMatch?.[1];
      codeWrap.querySelectorAll(":scope > span.lang, :scope > button.copy").forEach((n) => n.remove());
      if (lang) {
        const target = codeWrap.querySelector("pre code") ?? codeWrap.querySelector("pre");
        if (target && !/\blanguage-/u.test(target.getAttribute("class") ?? "")) {
          const existing = target.getAttribute("class");
          target.setAttribute("class", existing ? `${existing} language-${lang}` : `language-${lang}`);
        }
      }
    }
    for (const block of Array.from(root.querySelectorAll(".custom-block"))) {
      const kind = mapCalloutClassToKind(block.getAttribute("class") ?? "");
      const titleEl = block.querySelector(":scope > .custom-block-title, :scope > summary");
      replaceWithCalloutBlockquote(doc, block, kind, titleEl);
    }
  },
  skipTailPrune: true,
});
