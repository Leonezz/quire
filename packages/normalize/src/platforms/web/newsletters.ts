import {
  matchesCooperpressIssue,
  transformCooperpressIssueDom,
} from "../producers/cooperpress";
import { compileDeclarativeRecipe, metaValue, squeeze } from "../recipe-compiler";

export const cooperpressWebAdapter = compileDeclarativeRecipe({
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

const TWIR_HOSTS = new Set(["this-week-in-rust.org", "www.this-week-in-rust.org"]);

export const thisWeekInRustAdapter = compileDeclarativeRecipe({
  key: "this-week-in-rust",
  version: "1",
  match: ({ document, source }) =>
    TWIR_HOSTS.has(source.hostname.toLowerCase()) &&
    document.querySelector(".post-content") !== null,
  rootSelectors: ["article.post-content", "article .post-content", ".post-content"],
  metadataSelectors: {
    title: [".post-title a", "h1.post-title", ".post-title", "h1"],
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
      document.querySelector(".gh-content, .kg-callout-card, .kg-bookmark-card") !== null
    );
  },
  rootSelectors: [
    "article:not(.post-card) .gh-content",
    ".gh-content",
    "article.post:not(.post-card) .post-content",
    "article.post:not(.post-card) section#content",
  ],
  excludeRootSelector: ".post-card, .related-posts, .read-next, aside",
  metadataSelectors: {
    title: [".gh-article-title", ".post-full-title", "article:not(.post-card) h1"],
    byline: [".gh-article-author-name", ".author-name", "a[rel='author']"],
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
