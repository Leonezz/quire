import type { ArticlePlatformExtractor } from "../../types";

const TYPECHO_KEXUE_KEY = "typecho-kexue";
const KEXUE_HOSTS = new Set(["kexue.fm", "www.kexue.fm"]);

export const typechoKexueAdapter: ArticlePlatformExtractor = {
  key: TYPECHO_KEXUE_KEY,
  version: "1",
  apply({ document, source }) {
    if (!KEXUE_HOSTS.has(source.host)) return undefined;
    const generators = document.querySelectorAll('meta[name="generator"]');
    if (generators.length !== 1) return undefined;
    const generator = generators[0]?.getAttribute("content")?.trim();
    if (!generator?.startsWith("Typecho")) return undefined;
    const postContents = document.querySelectorAll("#PostContent");
    if (postContents.length !== 1) return undefined;

    const clone = document.cloneNode(true) as Document;
    const contentRoot = clone.querySelector("#PostContent");
    if (!contentRoot) return undefined;
    contentRoot.querySelectorAll("#content_tips, #pay").forEach((el) => el.remove());

    return {
      key: TYPECHO_KEXUE_KEY,
      version: "1",
      content: contentRoot.outerHTML,
    };
  },
};
