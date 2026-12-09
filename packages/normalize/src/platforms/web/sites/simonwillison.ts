import { compileDeclarativeRecipe, hostIs, withDefaultByline } from "../../recipe-compiler";

/** Simon Willison's Weblog & TIL (`simonwillison.net`). */
export const simonWillisonAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "simonwillison",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "simonwillison.net") &&
      document.querySelector("div.entry.entryPage, div.til-body") !== null,
    rootSelectors: ["div.entry.entryPage", "div.til-body"],
    metadataSelectors: {
      title: ["div.entry.entryPage h2", "meta[property='og:title']"],
      byline: ["meta[name='author']"],
      publishedAt: ["p.mobile-date"],
    },
    removeSelectors: [
      ".entryFooter",
      ".prevnext",
      "#hire-me",
      ".eads",
      ".elsewhere-in-this-issue",
    ],
    skipTailPrune: true,
  }),
  "Simon Willison",
);
