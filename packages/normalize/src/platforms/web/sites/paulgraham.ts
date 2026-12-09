import { hostIs, squeeze } from "../../recipe-compiler";
import type { ArticlePlatformExtractor } from "../../types";

/** Paul Graham Essays (`paulgraham.com`). */
export const paulgrahamAdapter: ArticlePlatformExtractor = {
  key: "paulgraham",
  version: "1",
  apply({ document, source }) {
    if (!hostIs(source, "paulgraham.com")) return undefined;
    const innerTables = Array.from(document.querySelectorAll("table table"));
    let bestTable: Element | undefined;
    let bestLen = 0;
    for (const table of innerTables) {
      if (table.querySelector("table")) continue;
      const len = squeeze(table.textContent).length;
      if (len > bestLen) {
        bestLen = len;
        bestTable = table;
      }
    }
    if (!bestTable || bestLen < 200) return undefined;

    const clone = bestTable.cloneNode(true) as Element;
    clone.querySelectorAll("script, style").forEach((s) => s.remove());
    const title =
      squeeze(document.title) ||
      squeeze(document.querySelector("td img[alt]")?.getAttribute("alt")) ||
      undefined;

    return {
      key: "paulgraham",
      version: "1",
      content: `<article data-platform-adapter="paulgraham">${clone.outerHTML}</article>`,
      ...(title ? { title } : {}),
      byline: "Paul Graham",
      skipTailPrune: true,
    };
  },
};
