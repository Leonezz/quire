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
