import { compileDeclarativeRecipe, hostIs } from "../../recipe-compiler";

/** Martin Fowler (`martinfowler.com`). */
export const martinFowlerAdapter = compileDeclarativeRecipe({
  key: "martinfowler",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "martinfowler.com") &&
    document.querySelector("article .paperBody, main article") !== null,
  rootSelectors: ["article .paperBody", "main article"],
  metadataSelectors: {
    title: ["main h1", "article h1"],
    byline: [".author a", ".author", "meta[name='author']"],
    publishedAt: ["p.date"],
  },
  removeSelectors: [
    ".furtherReading",
    ".similar-articles",
    ".topBox",
    ".author-photo",
    ".shares",
  ],
  skipTailPrune: true,
});
