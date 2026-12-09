import type { ReaderV2CalloutKind } from "../../../reader-document-v2-contract";
import { compileDeclarativeRecipe } from "../../recipe-compiler";

export const googleDevsiteAdapter = compileDeclarativeRecipe({
  key: "google-devsite",
  version: "1",
  match: ({ document }) => document.querySelector(".devsite-article-body") !== null,
  rootSelectors: [".devsite-article-body"],
  metadataSelectors: {
    title: ["h1.devsite-page-title", "article.devsite-article h1"],
    byline: [".wd-authors__name", ".devsite-article-meta .author"],
  },
  leadSelectors: {
    subtitle: [".devsite-page-title + p.wd-chapeau", ".wd-hero__copy"],
  },
  removeSelectors: [
    "devsite-toc",
    "devsite-page-rating",
    "devsite-feedback",
    "devsite-content-footer",
    "devsite-bookmark",
    "[class*='devsite-bookmark']",
    "[class*='tooltip']",
    ".wd-authors",
    "[class*='wd-author']",
    ".wd-pubdates",
    "button",
  ],
  transform(root, doc) {
    for (const aside of Array.from(root.querySelectorAll("aside"))) {
      const cls = (aside.getAttribute("class") ?? "").toLowerCase();
      let kind: ReaderV2CalloutKind = "note";
      if (cls.includes("key-point") || cls.includes("objective")) kind = "key-point";
      else if (cls.includes("warning")) kind = "warning";
      else if (cls.includes("caution")) kind = "caution";
      else if (cls.includes("tip") || cls.includes("success")) kind = "tip";
      const bq = doc.createElement("blockquote");
      bq.setAttribute("data-callout", kind);
      while (aside.firstChild) bq.appendChild(aside.firstChild);
      aside.replaceWith(bq);
    }
  },
  skipTailPrune: true,
});
