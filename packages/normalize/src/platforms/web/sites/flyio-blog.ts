import { compileDeclarativeRecipe, hostIs } from "../../recipe-compiler";

/** Fly.io Engineering Blog (`fly.io/blog/...`). */
export const flyioBlogAdapter = compileDeclarativeRecipe({
  key: "flyio-blog",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "fly.io") &&
    source.pathname.startsWith("/blog/") &&
    document.querySelector("main article") !== null,
  rootSelectors: ["main article > section", "main article"],
  metadataSelectors: {
    title: ["main h1", "h1"],
    byline: ["a[href*='/blog/authors/']", "dl dd a", "meta[name='author']"],
    publishedAt: ["time[datetime]"],
  },
  removeSelectors: ["aside", "nav", "form", "button"],
  skipTailPrune: true,
});
