import { compileDeclarativeRecipe, hostIs, withDefaultByline } from "../../recipe-compiler";

/** Jay Mody (`jaykmody.com`). */
export const jaykmodyAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "jaykmody",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "jaykmody.com") && document.querySelector("main") !== null,
    rootSelectors: ["main"],
    metadataSelectors: {
      title: ["main h1"],
    },
    removeSelectors: ["nav", "footer", "#toc", ".toc", "button"],
    skipTailPrune: true,
  }),
  "Jay Mody",
);
