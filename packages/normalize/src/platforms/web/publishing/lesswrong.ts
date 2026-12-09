import { compileDeclarativeRecipe } from "../../recipe-compiler";

const LESSWRONG_HOSTS = new Set([
  "lesswrong.com",
  "www.lesswrong.com",
  "alignmentforum.org",
  "www.alignmentforum.org",
  "forum.effectivealtruism.org",
]);

/** LessWrong, Alignment Forum & EA Forum (`.PostsPage-postContent`). */
export const lesswrongAdapter = compileDeclarativeRecipe({
  key: "lesswrong",
  version: "1",
  match: ({ document, source }) =>
    (LESSWRONG_HOSTS.has(source.hostname.toLowerCase()) ||
      document.querySelector(".PostsPage-postContent") !== null) &&
    document.querySelector(".PostsPage-postContent, #postBody .ContentStyles-base") !== null,
  rootSelectors: [
    ".PostsPage-postContent .commentOnSelection",
    ".PostsPage-postContent",
    "#postBody .ContentStyles-base",
  ],
  metadataSelectors: {
    title: [".PostsPageTitle-root", "h1.PostsPageTitle-root", "meta[property='og:title']"],
    byline: [".PostsAuthors-authorName a", ".PostsAuthors-authorName"],
    publishedAt: [
      ".PostsPageDate-date time[datetime]",
      ".LWPostsPageHeader-date time",
      ".PostsPageDate-date",
    ],
  },
  removeSelectors: [".PostsPageActions", ".PostActionsButton", "button"],
  skipTailPrune: true,
});
