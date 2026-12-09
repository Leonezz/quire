import { compileDeclarativeRecipe, metaValue, squeeze } from "../../recipe-compiler";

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
