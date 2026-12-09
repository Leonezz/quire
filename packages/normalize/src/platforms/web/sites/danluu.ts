import { compileDeclarativeRecipe, hostIs, withDefaultByline } from "../../recipe-compiler";

/** Dan Luu (`danluu.com`). */
export const danluuAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "danluu",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "danluu.com") && document.querySelector("main") !== null,
    rootSelectors: ["main"],
    metadataSelectors: {
      title: ["main h1", "title"],
    },
    removeSelectors: ["footer", "nav"],
    skipTailPrune: true,
  }),
  "Dan Luu",
);
