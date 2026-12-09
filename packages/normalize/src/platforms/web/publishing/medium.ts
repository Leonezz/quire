import { compileDeclarativeRecipe, hostIs, metaValue, squeeze } from "../../recipe-compiler";

export const mediumFullArticleAdapter = compileDeclarativeRecipe({
  key: "medium",
  version: "1",
  match: ({ document, source }) => {
    const appName =
      metaValue(document, "meta[property='al:ios:app_name']") ??
      metaValue(document, "meta[name='twitter:app:name:iphone']");
    return (
      (appName === "Medium" || hostIs(source, "medium.com")) &&
      document.querySelector("article") !== null
    );
  },
  rootSelectors: ["article"],
  metadataSelectors: {
    title: ["h1[data-testid='storyTitle']", "article h1"],
    byline: ["[data-testid='authorName']"],
  },
  removeSelectors: [
    ".speechify-ignore",
    "[data-testid='headerSocialShareButton']",
    "[data-testid='audioPlayButton']",
    "[data-testid='authorPhoto']",
    "button",
  ],
  transform(root) {
    for (const el of Array.from(
      root.querySelectorAll("[data-testid='authorName'], [data-testid='storyReadTime']"),
    )) {
      const bar = el.closest("div");
      if (
        bar &&
        squeeze(bar.textContent).length < 180 &&
        !bar.querySelector("h1, h2, p, figure, pre")
      ) {
        bar.remove();
      }
    }
  },
  skipTailPrune: true,
});
