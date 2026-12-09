import { compileDeclarativeRecipe } from "../../recipe-compiler";

export const beehiivWebAdapter = compileDeclarativeRecipe({
  key: "beehiiv",
  version: "1",
  match: ({ document, source }) => {
    const host = source.hostname.toLowerCase();
    return (
      (host.endsWith(".beehiiv.com") ||
        document.querySelector("script[src*='beehiiv'], link[href*='beehiiv']") !== null) &&
      document.querySelector("#content-blocks, div[data-beehiiv-post]") !== null
    );
  },
  rootSelectors: ["#content-blocks", "div[data-beehiiv-post]"],
  metadataSelectors: {
    title: ["h1", "meta[property='og:title']"],
    publishedAt: ["meta[property='article:published_time']", "time[datetime]"],
  },
  removeSelectors: ["form", "button", ".beehiiv-subscribe"],
  skipTailPrune: true,
});
