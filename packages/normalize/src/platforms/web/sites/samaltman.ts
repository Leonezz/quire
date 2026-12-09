import { compileDeclarativeRecipe, hostIs, withDefaultByline } from "../../recipe-compiler";

/** Sam Altman Essays (`samaltman.com`, `ia.samaltman.com`). */
export const samAltmanAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "samaltman",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "samaltman.com") &&
      document.querySelector("main article, article.post") !== null,
    rootSelectors: ["main article section.prose", "main article", "article.post"],
    metadataSelectors: {
      title: ["main h1", "article.post h2 a", "meta[property='og:title']"],
      publishedAt: ["time"],
    },
    skipTailPrune: true,
  }),
  "Sam Altman",
);
