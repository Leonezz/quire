import { compileDeclarativeRecipe, hostIs, squeeze } from "../../recipe-compiler";
import type { ArticlePlatformExtractor } from "../../types";

/** Official Rust Blog (`blog.rust-lang.org`). */
export const rustBlogAdapter: ArticlePlatformExtractor = {
  key: "rust-blog",
  version: "1",
  apply({ document, source }) {
    if (
      !hostIs(source, "blog.rust-lang.org") ||
      !document.querySelector("div.post")
    ) {
      return undefined;
    }
    let byline: string | undefined;
    let publishedAt: string | undefined;
    const metaText = squeeze(document.querySelector(".publish-date-author")?.textContent);
    if (metaText) {
      const parts = metaText.split(/\s*[·•|]\s*/u).filter(Boolean);
      if (parts.length >= 2) {
        publishedAt = parts[0];
        byline = parts.slice(1).join(", ").replace(/^by\s+/iu, "");
      }
    }
    const recipe = compileDeclarativeRecipe({
      key: "rust-blog",
      version: "1",
      match: () => true,
      rootSelectors: ["div.post"],
      metadataSelectors: {
        title: [
          "header h1",
          "section.white h1",
          "h2.post-title",
          "meta[property='og:title']",
        ],
      },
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
