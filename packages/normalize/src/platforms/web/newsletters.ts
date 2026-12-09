import {
  cooperpressPublicationOf,
  matchesCooperpressIssue,
  transformCooperpressIssueDom,
} from "../producers/cooperpress";
import { compileDeclarativeRecipe, metaValue, squeeze } from "../recipe-compiler";
import type { ArticlePlatformExtractor } from "../types";

const cooperpressDeclarative = compileDeclarativeRecipe({
  key: "cooperpress",
  version: "1",
  match: ({ document, source }) =>
    matchesCooperpressIssue(document, source.hostname),
  rootSelectors: ["#content", "main", "body"],
  metadataSelectors: {
    title: [
      "meta[property='og:title']",
      "meta[name='twitter:title']",
      "h1",
      "title",
    ],
    byline: ["meta[property='og:site_name']"],
  },
  transform(root, doc) {
    transformCooperpressIssueDom(root, doc);
  },
  skipTailPrune: true,
});

export const cooperpressWebAdapter: ArticlePlatformExtractor = {
  key: "cooperpress",
  version: "1",
  apply(ctx) {
    const applied = cooperpressDeclarative.apply(ctx);
    if (!applied) return undefined;
    const byline = applied.byline ?? cooperpressPublicationOf(ctx.source.hostname);
    return byline ? { ...applied, byline } : applied;
  },
};

const TWIR_HOSTS = new Set(["this-week-in-rust.org", "www.this-week-in-rust.org"]);

export const thisWeekInRustAdapter = compileDeclarativeRecipe({
  key: "this-week-in-rust",
  version: "1",
  match: ({ document, source }) =>
    TWIR_HOSTS.has(source.hostname.toLowerCase()) &&
    document.querySelector(".post-content") !== null,
  rootSelectors: ["article.post-content", "article .post-content", ".post-content"],
  metadataSelectors: {
    title: [".post-title a", "h1.post-title", ".post-title", "meta[property='og:title']"],
    byline: ["meta[name='author']"],
    publishedAt: [".post-title time[datetime]", "time[datetime]"],
  },
  removeSelectors: [".share-buttons", "nav", "footer"],
  skipTailPrune: true,
});

export const substackWebAdapter = compileDeclarativeRecipe({
  key: "substack",
  version: "1",
  match: ({ document }) =>
    document.querySelector(
      ".available-content .body.markup, article.newsletter-post .body.markup",
    ) !== null,
  rootSelectors: [".available-content .body.markup", "article.newsletter-post .body.markup"],
  metadataSelectors: {
    title: ["h1.post-title", "article.newsletter-post h1"],
    byline: [
      ".post-header .profile-hover-card-target a",
      ".byline-wrapper a[href*='substack.com']",
      ".post-header a[href*='/@']",
    ],
  },
  leadSelectors: {
    subtitle: ["h3.subtitle", ".post-header .subtitle"],
  },
  removeSelectors: [
    "[data-component-name='SubscribeWidget']",
    "[data-component-name='SubscriptionWidget']",
    "[data-component-name='ButtonCreateButton']",
    "[data-component-name='ShareButton']",
    "[data-component-name='LikeButton']",
    ".subscription-widget-wrap",
    ".button-wrapper",
    ".post-ufi",
    ".comments-page",
    ".image-link-expand",
    "button.restack-image",
    "button.view-image",
  ],
  transform(root, doc) {
    for (const fig of Array.from(root.querySelectorAll("figure"))) {
      for (const btn of Array.from(fig.querySelectorAll("button, .image-link-expand"))) btn.remove();
      const link = fig.querySelector("a.image-link");
      if (link && link.parentElement === fig) {
        const pic = link.querySelector("picture") ?? link.querySelector("img");
        if (pic) {
          fig.insertBefore(pic, link);
          link.remove();
        }
      }
    }
    for (const embed of Array.from(
      root.querySelectorAll(".digest-post-embed, [data-component-name='PostPreviewEmbed']"),
    )) {
      const link = embed.querySelector("a[href]");
      const href = link?.getAttribute("href");
      const cardTitle = squeeze(
        embed.querySelector(".digest-post-embed-title, h4, h3, strong")?.textContent ??
          link?.textContent,
      );
      if (href && cardTitle) {
        const bq = doc.createElement("blockquote");
        const p = doc.createElement("p");
        const a = doc.createElement("a");
        a.setAttribute("href", href);
        a.textContent = cardTitle;
        p.appendChild(a);
        bq.appendChild(p);
        embed.replaceWith(bq);
      }
    }
  },
  skipTailPrune: true,
});

export const ghostAdapter = compileDeclarativeRecipe({
  key: "ghost",
  version: "1",
  match: ({ document }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    return (
      /^Ghost\b/iu.test(gen) ||
      document.querySelector(
        ".gh-content, .kg-callout-card, .kg-bookmark-card, article.c-post .c-content",
      ) !== null
    );
  },
  rootSelectors: [
    "article:not(.post-card) .gh-content",
    ".gh-content",
    "article.c-post .c-content",
    ".c-post .c-content",
    "article.post:not(.post-card) .post-content",
    "article.post:not(.post-card) section#content",
  ],
  excludeRootSelector: ".post-card, .related-posts, .read-next, aside",
  metadataSelectors: {
    title: [
      ".gh-article-title",
      ".post-full-title",
      ".c-post-hero__title",
      "article:not(.post-card) h1",
    ],
    byline: [
      ".gh-article-author-name",
      ".author-name",
      ".c-post-hero__author a",
      ".c-widget-author__title",
      "a[rel='author']",
    ],
    publishedAt: [
      "meta[property='article:published_time']",
      "article time[datetime]",
      "time[datetime]",
    ],
  },
  removeSelectors: [
    ".gh-post-upgrade-cta",
    ".kg-signup-card",
    ".kg-header-card",
    ".comments",
    ".post-comments",
    ".related-posts",
    ".read-next",
  ],
  transform(root, doc) {
    for (const card of Array.from(root.querySelectorAll(".kg-callout-card"))) {
      const textEl = card.querySelector(".kg-callout-text") ?? card;
      const bq = doc.createElement("blockquote");
      bq.setAttribute("data-callout", "note");
      const p = doc.createElement("p");
      p.innerHTML = textEl.innerHTML;
      bq.appendChild(p);
      card.replaceWith(bq);
    }
    for (const card of Array.from(root.querySelectorAll(".kg-bookmark-card"))) {
      const a = card.querySelector("a.kg-bookmark-container, a[href]");
      const href = a?.getAttribute("href");
      const cardTitle = squeeze(
        card.querySelector(".kg-bookmark-title")?.textContent ?? a?.textContent,
      );
      const desc = squeeze(card.querySelector(".kg-bookmark-description")?.textContent);
      if (!href || !cardTitle) continue;
      const bq = doc.createElement("blockquote");
      const p1 = doc.createElement("p");
      const link = doc.createElement("a");
      link.setAttribute("href", href);
      const strong = doc.createElement("strong");
      strong.textContent = cardTitle;
      link.appendChild(strong);
      p1.appendChild(link);
      bq.appendChild(p1);
      if (desc) {
        const p2 = doc.createElement("p");
        p2.textContent = desc;
        bq.appendChild(p2);
      }
      card.replaceWith(bq);
    }
  },
  skipTailPrune: true,
});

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

export const buttondownWebAdapter = compileDeclarativeRecipe({
  key: "buttondown",
  version: "1",
  match: ({ document, source }) => {
    const host = source.hostname.toLowerCase();
    return (
      (host === "buttondown.com" ||
        host.endsWith(".buttondown.com") ||
        host === "buttondown.email" ||
        host.endsWith(".buttondown.email")) &&
      document.querySelector(".email-body, article .body, .archive-email") !== null
    );
  },
  rootSelectors: [".email-body", ".archive-email", "article .body"],
  metadataSelectors: {
    title: ["h1", "meta[property='og:title']"],
    publishedAt: ["time[datetime]", "meta[property='article:published_time']"],
  },
  removeSelectors: [".buttondown-footer", "form", "button", "footer"],
  skipTailPrune: true,
});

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
