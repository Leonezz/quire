import { compileDeclarativeRecipe, metaValue } from "../../recipe-compiler";

export const wordpressAdapter = compileDeclarativeRecipe({
  key: "wordpress",
  version: "1",
  match: ({ document }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    const bodyClass = document.body?.getAttribute("class") ?? "";
    const hasWpAssets =
      document.querySelector(
        "link[href*='/wp-content/'], script[src*='/wp-content/'], script[src*='/wp-includes/']",
      ) !== null;
    const isWp =
      /wordpress/iu.test(gen) ||
      /\bsingle-post\b|\bwp-singular\b|\bpostid-\d+\b/iu.test(bodyClass) ||
      hasWpAssets;
    if (!isWp) return false;
    return (
      document.querySelector(
        [
          "article.type-post .entry-content",
          "article.type-post .content-inner",
          "article.type-post .post-content",
          "article[id^='post-']:not(.in-article-card):not(.comment-body) .entry-content",
          "article[id^='post-']:not(.in-article-card):not(.comment-body) .article-content",
          ".single-post .post__content__section .post__content",
          ".single-post section.post__content",
          ".single-post .entry-content",
          "article#post-main .post__content",
        ].join(", "),
      ) !== null
    );
  },
  rootSelectors: [
    "article.type-post .entry-content",
    "article.type-post .content-inner",
    "article.type-post .post-content",
    "article[id^='post-']:not(.in-article-card):not(.comment-body) .entry-content",
    "article[id^='post-']:not(.in-article-card):not(.comment-body) .article-content",
    ".single-post .post__content__section .post__content",
    ".single-post section.post__content",
    ".single-post .entry-content",
    "div.entry-content",
  ],
  excludeRootSelector:
    ".comment-body, #comments, .comments-area, .in-article-card, .related-posts, aside, footer",
  metadataSelectors: {
    title: [
      "article.type-post .entry-title",
      "h1.post__title__title",
      "article[id^='post-']:not(.in-article-card) h1",
      "h1.entry-title",
      "main#start-of-content h1",
    ],
    byline: [
      ".author.vcard a",
      "span.meta-author a",
      "a[rel='author']",
      "a.author",
      ".byline .author",
      "meta[name='author']",
    ],
    publishedAt: [
      "meta[property='article:published_time']",
      "time.entry-date[datetime]",
      "article.type-post time[datetime]",
      "main time[datetime]",
      "span.meta-date.published",
    ],
  },
  leadSelectors: {
    subtitle: [".entry-subtitle", ".post-subtitle", ".standfirst", ".post__title__excerpt"],
    heroFigure: [
      "article.type-post > .post-thumbnail img",
      "article.type-post > figure.post-thumbnail",
      "article[id^='post-']:not(.in-article-card) > header figure",
    ],
  },
  removeSelectors: [
    ".sharedaddy",
    ".jp-relatedposts",
    ".jetpack_subscription_widget",
    "#jp-post-flair",
    ".yarpp-related",
    ".in-article-card",
    ".wpcnt",
    ".wpa",
    "#comments",
    ".comments-area",
    ".post-navigation",
    ".nav-links",
    ".author-bio",
    ".wp-block-post-comments",
    ".essb_links",
    ".heateor_sss_sharing_container",
    ".nectar-social",
    ".post-tags",
    "a[href*='twitter.com/share']",
    "a[href*='twitter.com/intent/tweet']",
  ],
});
