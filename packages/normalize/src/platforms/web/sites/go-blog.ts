import { compileDeclarativeRecipe, hostIs, squeeze } from "../../recipe-compiler";
import type { ArticlePlatformExtractor } from "../../types";

/** Official Go Blog (`go.dev/blog/...`). */
export const goBlogAdapter: ArticlePlatformExtractor = {
  key: "go-blog",
  version: "1",
  apply({ document, source }) {
    if (
      !hostIs(source, "go.dev") ||
      !source.pathname.startsWith("/blog/") ||
      !document.querySelector("div.Article")
    ) {
      return undefined;
    }
    let byline: string | undefined;
    let publishedAt: string | undefined;
    const authorEl = document.querySelector("div.Article p.author");
    if (authorEl) {
      const lines = (authorEl.innerHTML ?? "")
        .split(/<br\s*\/?>/iu)
        .map((part) => squeeze(part.replace(/<[^>]+>/gu, " ")))
        .filter(Boolean);
      if (lines.length >= 2) {
        byline = lines[0];
        publishedAt = lines[1];
      } else {
        const raw = squeeze(authorEl.textContent);
        const m = /^(.+?)\s+(\d{1,2}\s+[A-Z][a-z]+\s+\d{4})$/u.exec(raw);
        if (m) {
          byline = m[1];
          publishedAt = m[2];
        } else if (raw) {
          byline = raw;
        }
      }
    }

    const recipe = compileDeclarativeRecipe({
      key: "go-blog",
      version: "1",
      match: () => true,
      rootSelectors: ["div.Article > div.markdown", "div.Article"],
      metadataSelectors: {
        title: ["div.Article h1:not(.small)"],
      },
      removeSelectors: ["p.author", "#blogheading", ".prevnext"],
      skipTailPrune: true,
    });
    const applied = recipe.apply({ document, source });
    if (!applied) return undefined;
    return {
      ...applied,
      ...(byline ? { byline } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    };
  },
};
