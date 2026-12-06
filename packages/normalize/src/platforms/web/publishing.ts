import { compileDeclarativeRecipe, metaValue, squeeze } from "../recipe-compiler";
import type { ArticlePlatformExtractor } from "../types";

const CLOUDFLARE_BLOG_HOSTS = new Set(["blog.cloudflare.com"]);

export const mediumFullArticleAdapter = compileDeclarativeRecipe({
  key: "medium",
  version: "1",
  match: ({ document, source }) => {
    const appName =
      metaValue(document, "meta[property='al:ios:app_name']") ??
      metaValue(document, "meta[name='twitter:app:name:iphone']");
    const host = source.hostname.toLowerCase();
    return (
      (appName === "Medium" || host === "medium.com" || host.endsWith(".medium.com")) &&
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

export const cloudflareBlogAdapter: ArticlePlatformExtractor = {
  key: "cloudflare-blog",
  version: "1",
  apply({ document, source }) {
    if (
      !CLOUDFLARE_BLOG_HOSTS.has(source.hostname.toLowerCase()) ||
      !document.querySelector(
        "article .article-content, .post-content .article-content, article .post-content",
      )
    ) {
      return undefined;
    }
    const authors = Array.from(
      new Set(
        Array.from(
          document.querySelectorAll("article a[href*='/author/'], header a[href*='/author/']"),
        )
          .map((a) => squeeze(a.textContent))
          .filter(Boolean),
      ),
    );
    const byline = authors.length > 0 ? authors.slice(0, 6).join(", ") : undefined;

    const recipe = compileDeclarativeRecipe({
      key: "cloudflare-blog",
      version: "1",
      match: () => true,
      rootSelectors: [
        "article .article-content",
        ".post-content .article-content",
        "article .post-content",
      ],
      metadataSelectors: {
        title: ["article h1", "h1"],
      },
      leadSelectors: {
        heroFigure: [
          ".post-content > div img.pt-image-placeholder-media",
          ".post-content > div > img",
          ".post-content > figure",
          "article > figure",
        ],
      },
      removeSelectors: [
        "header",
        "template",
        ".image-lightbox",
        "button",
        "img[data-image-placeholder]",
        ".pt-image-placeholder",
        ".pt-portable-image-placeholder",
        "[id*='ai-search']",
        ".related-posts",
      ],
      skipTailPrune: true,
    });

    const applied = recipe.apply({ document, source });
    if (!applied) return undefined;
    return {
      ...applied,
      ...(byline ? { byline } : {}),
    };
  },
};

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
        "article.type-post .entry-content, article[id^='post-']:not(.in-article-card) .entry-content, .single-post .entry-content, article[id^='post-']:not(.in-article-card):not(.comment-body) .article-content, article#post-main .post__content",
      ) !== null
    );
  },
  rootSelectors: [
    "article.type-post .entry-content",
    "article[id^='post-']:not(.in-article-card):not(.comment-body) .entry-content",
    "article[id^='post-']:not(.in-article-card):not(.comment-body) .article-content",
    ".single-post .entry-content",
    "div.entry-content",
  ],
  excludeRootSelector:
    ".comment-body, #comments, .comments-area, .in-article-card, .related-posts, aside, footer",
  metadataSelectors: {
    title: [
      "article.type-post .entry-title",
      "article[id^='post-']:not(.in-article-card) h1",
      "h1.entry-title",
      "h1",
    ],
    byline: [".author.vcard a", "a[rel='author']", ".byline .author"],
    publishedAt: ["time.entry-date[datetime]", "article.type-post time[datetime]"],
  },
  leadSelectors: {
    subtitle: [".entry-subtitle", ".post-subtitle", ".standfirst"],
    heroFigure: [
      "article.type-post > .post-thumbnail img",
      "article.type-post > figure.post-thumbnail",
      "article[id^='post-']:not(.in-article-card) > header figure",
    ],
  },
  removeSelectors: [
    ".sharedaddy",
    ".jp-relatedposts",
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
    "a[href*='twitter.com/share']",
    "a[href*='twitter.com/intent/tweet']",
  ],
});

export const hugoJekyllAdapter = compileDeclarativeRecipe({
  key: "ssg-blog",
  version: "1",
  match: ({ document }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    const hasSsgFingerprint =
      /\b(?:hugo|jekyll|hexo|zola|eleventy)\b/iu.test(gen) ||
      document.querySelector("div.highlighter-rouge, table.lntable, div.chroma") !== null;
    if (!hasSsgFingerprint) return false;
    return (
      document.querySelector(
        "article .post-content, article.post-content, article .article-content, article .e-content, .post > .post-content, article.hentry .entry-content, article.post .entry",
      ) !== null
    );
  },
  rootSelectors: [
    "article .post-content",
    "article.post-content",
    "article .article-content",
    "article .e-content",
    ".post > .post-content",
    "article.hentry .entry-content",
    "article.post .entry",
  ],
  excludeRootSelector: "aside, footer, nav, #comments, .related",
  metadataSelectors: {
    title: ["h1.post-title", "h1.entry-title", "article h1", "h1"],
    byline: [".post-author", ".author-name", "span[itemprop='author']", "a[rel='author']"],
    publishedAt: ["time[datetime]", ".post-date", ".post-meta time"],
  },
  leadSelectors: {
    heroFigure: ["article .post-cover img", "article > figure.cover-image"],
  },
  removeSelectors: [
    ".post-nav",
    ".paginav",
    ".pagination",
    "#comments",
    ".utterances",
    ".giscus",
    "#disqus_thread",
    ".share-buttons",
    ".post-tags",
    ".related-posts",
  ],
  skipTailPrune: true,
});
