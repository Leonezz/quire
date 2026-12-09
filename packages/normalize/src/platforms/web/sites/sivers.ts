import { compileDeclarativeRecipe, hostIs } from "../../recipe-compiler";

/** Derek Sivers (`sive.rs`). */
export const siversAdapter = compileDeclarativeRecipe({
  key: "sivers",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "sive.rs") &&
    document.querySelector("main > article") !== null,
  rootSelectors: ["main > article"],
  metadataSelectors: {
    title: ["main > article header h1", "main > article h1"],
    byline: ["meta[name='author']"],
    publishedAt: ["main > article time"],
  },
  removeSelectors: ["#comments", "footer"],
  skipTailPrune: true,
});
