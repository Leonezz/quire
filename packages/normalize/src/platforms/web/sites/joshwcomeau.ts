import { compileDeclarativeRecipe, hostIs, squeeze } from "../../recipe-compiler";

/** Josh W. Comeau interactive React/CSS tutorials (`joshwcomeau.com`). */
export const joshComeauAdapter = compileDeclarativeRecipe({
  key: "joshwcomeau",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "joshwcomeau.com") &&
    document.querySelector("main > article") !== null,
  rootSelectors: ["main > article"],
  metadataSelectors: {
    title: ["main h1", "meta[property='og:title']"],
    byline: ["meta[name='author']"],
  },
  removeSelectors: [
    "aside[aria-label*='Table of Contents' i]",
    "nav",
    "form",
    "button",
  ],
  transform(root) {
    const last = root.lastElementChild;
    if (last && /^last updated on/iu.test(squeeze(last.textContent))) {
      last.remove();
    }
  },
  skipTailPrune: false,
});
