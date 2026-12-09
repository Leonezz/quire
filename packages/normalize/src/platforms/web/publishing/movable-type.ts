import { compileDeclarativeRecipe, metaValue, squeeze } from "../../recipe-compiler";
import type { ArticlePlatformExtractor } from "../../types";

/**
 * Movable Type blogs (`ruanyifeng.com/blog`, classic `#alpha .entry-asset` archives):
 * isolates `.entry-asset article.hentry` / `#main-content` while excluding `#related_entries` and `#comments`.
 */
export const movableTypeAdapter: ArticlePlatformExtractor = {
  key: "movable-type",
  version: "1",
  apply({ document, source }) {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    const bodyClass = document.body?.getAttribute("class") ?? "";
    const isMt =
      /movable\s*type/iu.test(gen) ||
      /\bmt-entry-archive\b/iu.test(bodyClass) ||
      document.querySelector("#alpha .entry-asset article.hentry") !== null;
    if (!isMt) return undefined;

    const rawAuthor = squeeze(
      document.querySelector(".entry-asset .asset-header .vcard.author, .asset-meta .vcard.author")
        ?.textContent,
    );
    const byline = rawAuthor.replace(/^(?:作者|author)\s*[:：]\s*/iu, "").trim() || undefined;
    const rawDate =
      squeeze(
        document
          .querySelector(".entry-asset abbr.published, .asset-meta abbr.published")
          ?.getAttribute("title"),
      ) ||
      squeeze(
        document.querySelector(".entry-asset abbr.published, .asset-meta .published")?.textContent,
      )
        .replace(/^(?:日期|date)\s*[:：]\s*/iu, "")
        .trim() ||
      undefined;

    const recipe = compileDeclarativeRecipe({
      key: "movable-type",
      version: "1",
      match: () => true,
      rootSelectors: [
        ".entry-asset #main-content",
        ".entry-asset article.hentry",
        ".entry-asset .asset-content",
        ".entry-asset .asset-body",
      ],
      excludeRootSelector: "#comments, #related_entries, .comments",
      metadataSelectors: {
        title: ["h1#page-title", ".entry-asset .asset-name"],
      },
      removeSelectors: [".asset-footer", ".asset-meta", "#related_entries", "#comments"],
      skipTailPrune: true,
    });
    const applied = recipe.apply({ document, source });
    if (!applied) return undefined;
    return {
      ...applied,
      ...(byline ? { byline } : {}),
      ...(rawDate ? { publishedAt: rawDate } : {}),
    };
  },
};
