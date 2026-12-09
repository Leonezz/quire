import { compileDeclarativeRecipe, squeeze } from "../../recipe-compiler";
import type { ArticlePlatformExtractor } from "../../types";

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
