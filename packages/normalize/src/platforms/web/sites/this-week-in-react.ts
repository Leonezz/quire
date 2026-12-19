import {
  normalizeThisWeekInReactTitle,
  transformThisWeekInReactDom,
} from "../../producers/this-week-in-react";
import { compileDeclarativeRecipe, hostIs } from "../../recipe-compiler";
import type { ArticlePlatformExtractor } from "../../types";

const thisWeekInReactDeclarative = compileDeclarativeRecipe({
  key: "this-week-in-react",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "thisweekinreact.com") &&
    document.querySelector("article .markdown, article") !== null,
  rootSelectors: ["article .markdown", "article div.markdown", "article"],
  metadataSelectors: {
    title: ["article header h1", "h1", "meta[property='og:title']"],
    publishedAt: [
      "article time[datetime]",
      "time[datetime]",
      "meta[property='article:published_time']",
    ],
  },
  removeSelectors: [
    "header",
    "footer",
    ".theme-blog-sidebar",
    "nav",
    ".pagination-nav",
    ".tocCollapsible",
    "[class*='tocCollapsible']",
    "[class*='blogPostFooter']",
    ".theme-edit-this-page",
  ],
  transform: (root) => transformThisWeekInReactDom(root),
  skipTailPrune: true,
});

export const thisWeekInReactWebAdapter: ArticlePlatformExtractor = {
  key: "this-week-in-react",
  version: "1",
  apply(ctx) {
    const applied = thisWeekInReactDeclarative.apply(ctx);
    if (!applied) return undefined;
    const title = normalizeThisWeekInReactTitle(applied.title) ?? applied.title;
    const byline = applied.byline ?? "Sébastien Lorber";
    return {
      ...applied,
      ...(title ? { title } : {}),
      byline,
    };
  },
};
