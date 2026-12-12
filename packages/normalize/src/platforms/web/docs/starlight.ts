import {
  compileDeclarativeRecipe,
  mapCalloutClassToKind,
  replaceWithCalloutBlockquote,
} from "../../recipe-compiler";

/**
 * Astro Starlight (`.sl-markdown-content`, `aside.starlight-aside`):
 * powers Cloudflare Docs, Astro Docs, Biome, and modern developer portals.
 */
export const starlightAdapter = compileDeclarativeRecipe({
  key: "starlight",
  version: "1",
  match: ({ document }) =>
    document.querySelector(".sl-markdown-content") !== null,
  rootSelectors: [".sl-markdown-content"],
  metadataSelectors: {
    title: ["h1#_top", ".content-panel h1"],
    publishedAt: ["footer time[datetime]", "time[datetime]"],
  },
  removeSelectors: [
    ".sl-anchor-link",
    ".sr-only",
    ".expressive-code .copy",
    "figcaption.header",
    "button",
  ],
  transform(root, doc) {
    // Expressive Code uses one div per source line and a lone newline for a blank line.
    for (const code of Array.from(root.querySelectorAll(".expressive-code pre > code"))) {
      const lines = Array.from(code.querySelectorAll(":scope > .ec-line"));
      if (!lines.length) continue;
      code.textContent = lines.map((line) => {
        const source = line.querySelector(":scope > .code") ?? line;
        return (source.textContent ?? "").replace(/\r?\n$/u, "") + "\n";
      }).join("");
      const language = code.parentElement?.getAttribute("data-language");
      if (language && /^[a-z0-9_+#.-]+$/iu.test(language)) {
        code.classList.add(`language-${language}`);
      }
    }
    for (const aside of Array.from(root.querySelectorAll("aside.starlight-aside"))) {
      const kind = mapCalloutClassToKind(aside.getAttribute("class") ?? "");
      const titleEl = aside.querySelector(".starlight-aside__title");
      titleEl?.querySelectorAll("svg").forEach((s) => s.remove());
      const content = aside.querySelector(".starlight-aside__content");
      replaceWithCalloutBlockquote(doc, aside, kind, titleEl, content);
    }
  },
  skipTailPrune: true,
});
