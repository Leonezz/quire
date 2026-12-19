import { transformTwirIssueBody } from "../../producers/this-week-in-rust";
import { compileDeclarativeRecipe, hostIs } from "../../recipe-compiler";

export const thisWeekInRustAdapter = compileDeclarativeRecipe({
  key: "this-week-in-rust",
  version: "2",
  match: ({ document, source }) =>
    hostIs(source, "this-week-in-rust.org") &&
    document.querySelector(".post-content") !== null,
  rootSelectors: ["article.post-content", "article .post-content", ".post-content"],
  metadataSelectors: {
    title: [".post-title a", "h1.post-title", ".post-title", "meta[property='og:title']"],
    byline: ["meta[name='author']"],
    publishedAt: [".post-title time[datetime]", "time[datetime]"],
  },
  removeSelectors: [".share-buttons", "nav", "footer"],
  transform: (root) => transformTwirIssueBody(root),
  skipTailPrune: true,
});
