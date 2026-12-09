import {
  compileDeclarativeRecipe,
  mapCalloutClassToKind,
  metaValue,
  replaceWithCalloutBlockquote,
  squeeze,
} from "../../recipe-compiler";

/**
 * Sphinx documentation (ReadTheDocs, Furo, PyData, Python Official Docs):
 * powers docs.python.org, PyTorch docs, NumPy, SciPy, LLVM, and Linux kernel docs.
 */
export const sphinxAdapter = compileDeclarativeRecipe({
  key: "sphinx",
  version: "1",
  match: ({ document }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    return (
      /\bsphinx\b/iu.test(gen) ||
      document.querySelector(
        "div.sphinxsidebar, .bd-article-container article.bd-article, div.document div.body a.headerlink, article[role='main'] a.headerlink",
      ) !== null
    );
  },
  rootSelectors: [
    ".bd-article-container article.bd-article",
    "article[role='main']",
    "div.document div.body[role='main']",
    "div.document div.body",
  ],
  metadataSelectors: {
    title: [
      ".bd-article h1",
      "article[role='main'] h1",
      "div.document div.body h1",
    ],
  },
  removeSelectors: [
    "a.headerlink",
    ".sphinxsidebar",
    ".clearer",
    "button.copybtn",
    ".prev-next-area",
    ".rst-footer-buttons",
  ],
  transform(root, doc) {
    for (const h1 of Array.from(root.querySelectorAll("h1"))) {
      h1.textContent = squeeze(h1.textContent).replace(/[¶#]+$/u, "").trim();
    }
    for (const adm of Array.from(root.querySelectorAll("div.admonition"))) {
      const kind = mapCalloutClassToKind(adm.getAttribute("class") ?? "");
      const titleEl = adm.querySelector(":scope > p.admonition-title");
      replaceWithCalloutBlockquote(doc, adm, kind, titleEl);
    }
  },
  skipTailPrune: true,
});
