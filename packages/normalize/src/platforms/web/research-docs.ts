import type { ReaderV2CalloutKind } from "../../reader-document-v2-contract";
import { compileDeclarativeRecipe, metaValue, squeeze } from "../recipe-compiler";
import type { ArticlePlatformExtractor } from "../types";

function extractLatexmlAuthors(document: Document): string | undefined {
  const names = Array.from(document.querySelectorAll(".ltx_authors .ltx_personname"))
    .map((el) => {
      const chunks: string[] = [];
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === 1 && (node as Element).tagName.toLowerCase() === "br") break;
        chunks.push(node.textContent ?? "");
      }
      return squeeze(chunks.join(""));
    })
    .filter(Boolean);
  return names.length > 0 ? names.slice(0, 8).join(", ") : undefined;
}

export const arxivLatexmlAdapter: ArticlePlatformExtractor = {
  key: "arxiv-latexml",
  version: "1",
  apply({ document, source }) {
    if (!document.querySelector("article.ltx_document, .ltx_document")) return undefined;
    const byline = extractLatexmlAuthors(document);

    const recipe = compileDeclarativeRecipe({
      key: "arxiv-latexml",
      version: "1",
      match: () => true,
      rootSelectors: ["article.ltx_document", ".ltx_document"],
      metadataSelectors: {
        title: [".ltx_title_document"],
      },
      removeSelectors: [
        ".ltx_page_navbar",
        ".ltx_page_header",
        ".ltx_page_footer",
        ".ltx_authors",
        ".ltx_dates",
        ".ltx_ERROR",
        "button",
      ],
      transform(root, doc) {
        const titleEl = root.querySelector(".ltx_title_document");
        if (titleEl) {
          titleEl.querySelectorAll(".ltx_tag").forEach((t) => t.remove());
        }
        const abs = root.querySelector(".ltx_abstract");
        if (abs) {
          const absTitle = abs.querySelector(".ltx_title_abstract");
          if (absTitle) {
            const h2 = doc.createElement("h2");
            h2.textContent = squeeze(absTitle.textContent) || "Abstract";
            absTitle.replaceWith(h2);
          }
        }
      },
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

export const distillAdapter = compileDeclarativeRecipe({
  key: "distill",
  version: "1",
  match: ({ document }) => document.querySelector("d-article") !== null,
  rootSelectors: ["d-article"],
  metadataSelectors: {
    title: ["d-title h1", "h1"],
    byline: ["d-byline .authors a", "d-byline .author"],
  },
  leadSelectors: {
    subtitle: ["d-title p"],
  },
  transform(root, doc, { document }) {
    const footnotes = Array.from(root.querySelectorAll("d-footnote"));
    if (footnotes.length > 0) {
      const section = doc.createElement("section");
      section.setAttribute("class", "footnotes");
      const ol = doc.createElement("ol");
      footnotes.forEach((fn, index) => {
        const num = index + 1;
        const id = `distill-fn-${num}`;
        const li = doc.createElement("li");
        li.setAttribute("id", id);
        li.innerHTML = fn.innerHTML;
        ol.appendChild(li);

        const sup = doc.createElement("sup");
        const a = doc.createElement("a");
        a.setAttribute("href", `#${id}`);
        a.setAttribute("data-footnote-ref", "");
        a.textContent = String(num);
        sup.appendChild(a);
        fn.replaceWith(sup);
      });
      section.appendChild(ol);
      root.appendChild(section);
    }

    const citationList = document.querySelector("d-citation-list, d-appendix .citation-list");
    if (citationList && squeeze(citationList.textContent).length > 0) {
      const bib = doc.createElement("section");
      bib.setAttribute("class", "references");
      bib.innerHTML = citationList.innerHTML;
      root.appendChild(bib);
    }
  },
  skipTailPrune: true,
});

function quartoCalloutKind(el: Element): ReaderV2CalloutKind {
  const cls = (el.getAttribute("class") ?? "").toLowerCase();
  if (cls.includes("warning")) return "warning";
  if (cls.includes("caution") || cls.includes("danger") || cls.includes("important")) {
    return cls.includes("important") ? "important" : "caution";
  }
  if (cls.includes("tip")) return "tip";
  return "note";
}

export const quartoPandocAdapter = compileDeclarativeRecipe({
  key: "quarto-pandoc",
  version: "1",
  match: ({ document }) => {
    const gen = (metaValue(document, "meta[name='generator']") ?? "").toLowerCase();
    return (
      document.querySelector("#quarto-document-content") !== null ||
      gen.startsWith("quarto") ||
      gen === "pandoc"
    );
  },
  rootSelectors: ["#quarto-document-content", "main.content", ".main-container", "body"],
  metadataSelectors: {
    title: ["h1.title", "#title-block-header h1", "h1"],
    byline: [".quarto-title-meta-contents p", ".author", "meta[name='author']"],
  },
  removeSelectors: [
    "#TOC",
    "nav#TOC",
    "#quarto-margin-sidebar",
    "#quarto-sidebar",
    ".code-copy-button",
    "header#title-block-header",
    ".quarto-categories",
    ".quarto-title-meta",
  ],
  leadSelectors: {
    subtitle: [
      "header#title-block-header .subtitle",
      "header#title-block-header .description",
    ],
  },
  transform(root, doc) {
    for (const callout of Array.from(root.querySelectorAll("div.callout"))) {
      const kind = quartoCalloutKind(callout);
      const header = squeeze(
        callout.querySelector(".callout-header, .callout-title-container")?.textContent,
      );
      const bodyEl = callout.querySelector(".callout-body-container, .callout-body") ?? callout;
      const bq = doc.createElement("blockquote");
      bq.setAttribute("data-callout", kind);
      if (header && !/^(?:note|tip|important|warning|caution)$/iu.test(header)) {
        const p = doc.createElement("p");
        const strong = doc.createElement("strong");
        strong.textContent = header;
        p.appendChild(strong);
        bq.appendChild(p);
      }
      for (const child of Array.from(bodyEl.childNodes)) {
        bq.appendChild(child.cloneNode(true));
      }
      callout.replaceWith(bq);
    }
  },
  skipTailPrune: true,
});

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
