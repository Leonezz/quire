import { compileDeclarativeRecipe, hostIs, withDefaultByline } from "../../recipe-compiler";

/** Dan Abramov's Overreacted (`overreacted.io`). */
export const overreactedAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "overreacted",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "overreacted.io") &&
      document.querySelector("article .markdown, main article") !== null,
    rootSelectors: ["article .markdown", "main article"],
    metadataSelectors: {
      title: ["article h1"],
      publishedAt: ["article time[datetime]"],
    },
    removeSelectors: ["footer", "nav", "button"],
    skipTailPrune: false,
  }),
  "Dan Abramov",
);
