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

/**
 * Movable Type blogs (`ruanyifeng.com/blog`, classic `#alpha .entry-asset` archives):
 * isolates `.entry-asset article.hentry` / `#main-content` while excluding `#related_entries` and `#comments`.
 */
export const movableTypeAdapter: ArticlePlatformExtractor = {
  key: "movable-type",
  version: "1",
  apply({ document, source }) {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    const bodyClass = document.body?.getAttribute("class") ?? "";
    const isMt =
      /movable\s*type/iu.test(gen) ||
      /\bmt-entry-archive\b/iu.test(bodyClass) ||
      document.querySelector("#alpha .entry-asset article.hentry") !== null;
    if (!isMt) return undefined;

    const rawAuthor = squeeze(
      document.querySelector(".entry-asset .asset-header .vcard.author, .asset-meta .vcard.author")
        ?.textContent,
    );
    const byline = rawAuthor.replace(/^(?:作者|author)\s*[:：]\s*/iu, "").trim() || undefined;
    const rawDate =
      squeeze(
        document
          .querySelector(".entry-asset abbr.published, .asset-meta abbr.published")
          ?.getAttribute("title"),
      ) ||
      squeeze(
        document.querySelector(".entry-asset abbr.published, .asset-meta .published")?.textContent,
      )
        .replace(/^(?:日期|date)\s*[:：]\s*/iu, "")
        .trim() ||
      undefined;

    const recipe = compileDeclarativeRecipe({
      key: "movable-type",
      version: "1",
      match: () => true,
      rootSelectors: [
        ".entry-asset #main-content",
        ".entry-asset article.hentry",
        ".entry-asset .asset-content",
        ".entry-asset .asset-body",
      ],
      excludeRootSelector: "#comments, #related_entries, .comments",
      metadataSelectors: {
        title: ["h1#page-title", ".entry-asset .asset-name"],
      },
      removeSelectors: [".asset-footer", ".asset-meta", "#related_entries", "#comments"],
      skipTailPrune: true,
    });
    const applied = recipe.apply({ document, source });
    if (!applied) return undefined;
    return {
      ...applied,
      ...(byline ? { byline } : {}),
      ...(rawDate ? { publishedAt: rawDate } : {}),
    };
  },
};

const SSG_BODY_SELECTORS = [
  "article.post-single .post-content", // Hugo PaperMod (lilianweng, etc.)
  "article.entry .entry-content", // Hugo Minimo (hillelwayne)
  "article .post-content",
  "article.post-content",
  "article .article-content",
  "article .e-content",
  ".post > .post-content",
  "article.hentry .entry-content",
  "article.hentry > main", // jvns.ca
  "article.post .entry", // Jekyll Now (jalammar, *.github.io)
  "article .entry-content", // Pelican / Octopress / Hexo (eli.thegreenplace.net)
  "div.note.single .notebody", // eugeneyan.com
  "article #markdownBody.markdownBody", // Hakyll (gwern.net)
  "#markdownBody.markdownBody",
  ".page-html .markup-container.page-markup", // Zola / custom (fasterthanli.me)
  "div.content.posts article", // Hugo Coder (mtlynch.io)
  "main > content", // Hugo custom <content> (vickiboykis.com)
  "main > article.single", // nullprogram.com
  "div.site > div.post", // brendangregg.com
  "div#wrap > div#content .col-md-8", // Hakyll Bootstrap (colah.github.io)
] as const;

export const hugoJekyllAdapter = compileDeclarativeRecipe({
  key: "ssg-blog",
  version: "1",
  match: ({ document, source }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    const host = source.hostname.toLowerCase();
    const hasExplicitSsgTemplate = document.querySelector(SSG_BODY_SELECTORS.join(", ")) !== null;
    if (hasExplicitSsgTemplate) return true;
    const isSsgHostOrGen =
      /\b(?:hugo|jekyll|hexo|zola|eleventy|hakyll|pelican)\b/iu.test(gen) ||
      host.endsWith(".github.io") ||
      document.querySelector("div.highlighter-rouge, table.lntable, div.chroma") !== null;
    return isSsgHostOrGen && document.querySelector("main > article") !== null;
  },
  rootSelectors: [...SSG_BODY_SELECTORS, "main > article"],
  excludeRootSelector: "aside, footer, nav, #comments, .comments, .related",
  metadataSelectors: {
    title: [
      "h1.post-title",
      "h1.entry-title",
      "h1.page-title",
      "div.note.single h1.title",
      "article.entry h1.title",
      "div.content.posts h1.title",
    ],
    byline: [
      "meta[name='author']",
      ".post-author",
      ".author-name",
      "span[itemprop='author']",
      "a[rel='author']",
    ],
    publishedAt: [
      "meta[property='article:published_time']",
      "time[datetime]",
      "time.date",
      "time.meta",
      ".post-date",
      ".post-meta time",
      "article.post .date",
    ],
  },
  leadSelectors: {
    heroFigure: ["article .post-cover img", "article > figure.cover-image"],
  },
  removeSelectors: [
    ".post-nav",
    ".paginav",
    ".pagination",
    "#more-posts",
    "#comments",
    "#comments_button",
    ".utterances",
    ".giscus",
    "#disqus_thread",
    ".share-buttons",
    ".share",
    ".sharing",
    ".post-tags",
    ".related-posts",
    "#table-of-contents",
    ".toc",
    "noscript",
  ],
  transform(root, doc) {
    // Pelican / Docutils reStructuredText inline code literals (`<tt class="docutils literal">`).
    for (const tt of Array.from(root.querySelectorAll("tt"))) {
      const code = doc.createElement("code");
      code.textContent = tt.textContent ?? "";
      tt.replaceWith(code);
    }
    const dateDiv = root.querySelector(":scope > .date, .date");
    if (dateDiv) {
      const cleaned = squeeze(dateDiv.textContent).replace(/^written\s+on\s+/iu, "");
      if (/^[A-Z][a-z]+\s+\d{1,2},\s+\d{4}$/u.test(cleaned)) {
        const time = doc.createElement("time");
        time.setAttribute("datetime", cleaned);
        time.textContent = cleaned;
        dateDiv.replaceWith(time);
      }
    }
  },
  skipTailPrune: false,
});
