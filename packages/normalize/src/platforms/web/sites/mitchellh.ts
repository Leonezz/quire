import { compileDeclarativeRecipe, hostIs, withDefaultByline } from "../../recipe-compiler";

/** Mitchell Hashimoto (`mitchellh.com`). */
export const mitchellhAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "mitchellh",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "mitchellh.com") &&
      document.querySelector("main .prose") !== null,
    rootSelectors: ["main .prose"],
    metadataSelectors: {
      title: ["meta[property='og:title']"],
      publishedAt: ["meta[property='article:published_time']", "time[datetime]"],
    },
    skipTailPrune: true,
  }),
  "Mitchell Hashimoto",
);
