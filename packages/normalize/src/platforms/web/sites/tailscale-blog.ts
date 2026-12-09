import { compileDeclarativeRecipe, hostIs } from "../../recipe-compiler";

/** Tailscale Engineering Blog (`tailscale.com/blog/...`). */
export const tailscaleBlogAdapter = compileDeclarativeRecipe({
  key: "tailscale-blog",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "tailscale.com") &&
    source.pathname.startsWith("/blog/") &&
    document.querySelector(".blog-content-prose, main article") !== null,
  rootSelectors: [".blog-content-prose", "main article"],
  metadataSelectors: {
    title: ["main h1", "h1"],
    byline: ["a[href*='/blog/author/']", "meta[name='author']"],
    publishedAt: ["time[datetime]", "meta[property='article:published_time']"],
  },
  removeSelectors: ["nav", "aside", "form", "button"],
  skipTailPrune: true,
});
