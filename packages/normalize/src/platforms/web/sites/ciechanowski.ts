import { compileDeclarativeRecipe, hostIs } from "../../recipe-compiler";

/** Bartosz Ciechanowski interactive visual essays (`ciechanow.ski`). */
export const ciechanowskiAdapter = compileDeclarativeRecipe({
  key: "ciechanowski",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "ciechanow.ski") &&
    document.querySelector("#content .article") !== null,
  rootSelectors: ["#content .article"],
  metadataSelectors: {
    title: ["h1.post_title"],
    byline: ["meta[name='author']"],
    publishedAt: [".post_date"],
  },
  skipTailPrune: true,
});
