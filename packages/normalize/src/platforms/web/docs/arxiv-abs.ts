import { compileDeclarativeRecipe, hostIs, squeeze } from "../../recipe-compiler";
import type { ArticlePlatformExtractor } from "../../types";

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
    if (!hostIs(source, "arxiv.org") || !/^\/abs\//u.test(source.pathname)) {
      return undefined;
    }
    if (!document.querySelector("#abs, blockquote.abstract")) return undefined;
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
        ".mobile-submission-download",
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
          const section = doc.createElement("section");
          const h2 = doc.createElement("h2");
          h2.textContent = "Abstract";
          const p = doc.createElement("p");
          while (abs.firstChild) {
            p.appendChild(abs.firstChild);
          }
          section.append(h2, p);
          abs.replaceWith(section);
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
