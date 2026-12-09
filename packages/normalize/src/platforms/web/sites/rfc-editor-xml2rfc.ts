import type { ArticlePlatformExtractor } from "../../types";

const RFC_EDITOR_KEY = "rfc-editor-xml2rfc";
const RFC_EDITOR_HOSTS = new Set(["rfc-editor.org", "www.rfc-editor.org"]);

export const rfcEditorAdapter: ArticlePlatformExtractor = {
  key: RFC_EDITOR_KEY,
  version: "1",
  apply({ document, source }) {
    if (!RFC_EDITOR_HOSTS.has(source.host)) return undefined;
    const pathMatch = /^\/rfc\/rfc(\d+)\.html?$/iu.exec(source.pathname);
    if (!pathMatch) return undefined;

    const generators = document.querySelectorAll('meta[name="generator"]');
    const numbers = document.querySelectorAll('meta[name="rfc.number"]');
    const titles = document.querySelectorAll("h1#title");
    if (
      generators.length !== 1 ||
      !generators[0]?.getAttribute("content")?.trim().startsWith("xml2rfc ") ||
      numbers.length !== 1 ||
      numbers[0]?.getAttribute("content")?.trim() !== pathMatch[1] ||
      titles.length !== 1
    ) {
      return undefined;
    }

    const clone = document.cloneNode(true) as Document;
    const body = clone.body;
    if (!body) return undefined;
    body
      .querySelectorAll(
        "script, style, table.ears, #external-metadata, #internal-metadata, #rfcnum, #toc, .docInfo, a.pilcrow",
      )
      .forEach((el) => el.remove());

    return {
      key: RFC_EDITOR_KEY,
      version: "1",
      content: `<article data-source-format="xml2rfc">${body.innerHTML}</article>`,
    };
  },
};
