import { compileDeclarativeRecipe, squeeze } from "../../recipe-compiler";
import type { ArticlePlatformExtractor } from "../../types";
import { publicationPdf, scholarlyPage } from "./scholarly-venues";

const DOWNLOAD_LINKS = "a.mobile-submission-download[href], a.download-pdf[href], .full-text a[href]";

function extractAbsAuthors(document: Document): string | undefined {
  const names = Array.from(document.querySelectorAll("#abs .authors a, .authors a"))
    .map((el) => squeeze(el.textContent))
    .filter(Boolean);
  return names.length > 0 ? names.slice(0, 12).join(", ") : undefined;
}

function extractAbsTitle(document: Document): string | undefined {
  const meta = squeeze(
    document.querySelector("meta[name='citation_title']")?.getAttribute("content"),
  );
  if (meta) return meta;
  const heading = document.querySelector("#abs h1.title, h1.title");
  if (!heading) return undefined;
  const clone = heading.cloneNode(true) as Element;
  clone.querySelectorAll(".descriptor").forEach((el) => el.remove());
  return squeeze(clone.textContent) || undefined;
}

export const arxivAbsAdapter: ArticlePlatformExtractor = {
  key: "arxiv-abs",
  version: "1",
  apply({ document, source }) {
    if (!scholarlyPage("arxiv-abs", source)) return undefined;
    if (!document.querySelector("#abs blockquote.abstract, .leftcolumn blockquote.abstract")) return undefined;
    const pdf = publicationPdf(document, source, "arxiv-abs", DOWNLOAD_LINKS + ", #download-button-info a[href]");
    const title = extractAbsTitle(document);
    const byline = extractAbsAuthors(document);

    const recipe = compileDeclarativeRecipe({
      key: "arxiv-abs",
      version: "1",
      match: () => true,
      rootSelectors: ["#abs", ".leftcolumn"],
      metadataSelectors: {
        publishedAt: ["meta[name='citation_date']", "meta[name='citation_online_date']"],
      },
      removeSelectors: [
        ".subheader",
        "#download-button-info",
        ".extra-services",
        ".abs-button",
        ".bib-modal",
        ".dateline",
        ".submission-history",
        ".button-and-tooltip",
        "button",
        "script",
        "style",
        "noscript",
      ],
      transform(root, doc) {
        for (const el of Array.from(root.querySelectorAll("h1.title, .authors"))) {
          el.remove();
        }
        const abs = root.querySelector("blockquote.abstract");
        if (abs) {
          abs.querySelectorAll(".descriptor").forEach((d) => d.remove());
          if (!squeeze(abs.textContent)) return;
          const downloads = new Set<Element>();
          for (const link of Array.from(root.querySelectorAll(DOWNLOAD_LINKS))) {
            if (abs.contains(link)) continue;
            const group = link.closest(".full-text");
            if (group && !group.contains(abs)) downloads.add(group);
            if (pdf?.duplicates(link)) link.remove();
            else if (!group) downloads.add(link);
          }
          const section = doc.createElement("section");
          section.setAttribute("role", "doc-abstract");
          const h2 = doc.createElement("h2");
          h2.textContent = "Abstract";
          const p = doc.createElement("p");
          while (abs.firstChild) {
            p.appendChild(abs.firstChild);
          }
          section.append(h2, p);
          const article = doc.createElement("article");
          article.setAttribute("role", "article");
          article.setAttribute("data-source-format", "arxiv-abs");
          article.innerHTML = pdf?.html ?? "";
          article.prepend(section);
          // Keep alternative formats with the abstract. A link-only block
          // before the article would otherwise be pruned as site navigation.
          for (const group of downloads) {
            if (squeeze(group.textContent) || group.matches("a[href]") || group.querySelector("a[href]")) article.append(group);
          }
          abs.replaceWith(article);
        }
      },
      skipTailPrune: true,
    });

    const applied = recipe.apply({ document, source });
    if (!applied) return undefined;
    return {
      ...applied,
      ...(title ? { title } : {}),
      ...(byline ? { byline } : {}),
    };
  },
};
