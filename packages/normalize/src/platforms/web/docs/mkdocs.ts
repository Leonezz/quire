import {
  compileDeclarativeRecipe,
  mapCalloutClassToKind,
  replaceWithCalloutBlockquote,
} from "../../recipe-compiler";

/**
 * MkDocs & Material for MkDocs (`article.md-content__inner`):
 * powers FastAPI, Pydantic, HuggingFace guides, jxnl.co, and Python/ML docs.
 */
export const mkdocsAdapter = compileDeclarativeRecipe({
  key: "mkdocs",
  version: "1",
  match: ({ document }) =>
    document.querySelector(
      "article.md-content__inner, .md-container .md-content__inner",
    ) !== null,
  rootSelectors: ["article.md-content__inner", ".md-content__inner"],
  metadataSelectors: {
    title: ["article.md-content__inner > h1", ".md-content__inner h1"],
    byline: [".md-post__authors a", ".md-post__authors", "meta[name='author']"],
    publishedAt: [".md-post__meta time[datetime]", "time[datetime]"],
  },
  removeSelectors: [
    ".headerlink",
    ".md-content__button",
    ".md-source-file",
    ".md-feedback",
    "aside.md-post",
    "#__comments",
    "#__comment",
    ".giscus",
    "button",
  ],
  transform(root, doc) {
    for (const adm of Array.from(
      root.querySelectorAll(
        "div.admonition, details.note, details.tip, details.warning, details.danger, details.info, details.important, details.caution, details.example, details.question",
      ),
    )) {
      const kind = mapCalloutClassToKind(adm.getAttribute("class") ?? "");
      const titleEl = adm.querySelector(":scope > .admonition-title, :scope > summary");
      replaceWithCalloutBlockquote(doc, adm, kind, titleEl);
    }
  },
  skipTailPrune: false,
});
