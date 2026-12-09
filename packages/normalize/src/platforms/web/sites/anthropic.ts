import { compileDeclarativeRecipe, hostIs, withDefaultByline } from "../../recipe-compiler";

/** Anthropic Research, Engineering & News (`anthropic.com/research/...`, `anthropic.com/engineering/...`). */
export const anthropicAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "anthropic",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "anthropic.com") &&
      document.querySelector("main#main-content article, [class*='PostDetail']") !== null,
    rootSelectors: [
      "main#main-content article article",
      "[class*='Body-module'][class*='__body']",
      "main#main-content article",
    ],
    metadataSelectors: {
      title: ["h1[class*='PostDetail']", "main#main-content h1"],
      publishedAt: ["main#main-content time[datetime]", "meta[property='article:published_time']"],
    },
    removeSelectors: [
      "section[class*='LandingPageSection']",
      "[class*='LinkGrid']",
      "nav",
      "button",
      "form",
    ],
    skipTailPrune: true,
  }),
  "Anthropic",
);
