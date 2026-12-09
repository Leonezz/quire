import { compileDeclarativeRecipe, metaValue } from "../../recipe-compiler";

/**
 * MediaWiki & Wikipedia (`#mw-content-text .mw-parser-output`):
 * strips infoboxes, navboxes, hatnotes, `[edit]` links, and citation backlink clutter.
 */
export const mediawikiAdapter = compileDeclarativeRecipe({
  key: "mediawiki",
  version: "1",
  match: ({ document }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    return (
      /^MediaWiki\b/iu.test(gen) ||
      document.querySelector("#mw-content-text .mw-parser-output") !== null
    );
  },
  rootSelectors: ["#mw-content-text .mw-parser-output"],
  metadataSelectors: {
    title: ["h1#firstHeading", "#firstHeading"],
  },
  removeSelectors: [
    ".mw-editsection",
    ".infobox",
    ".infobox_v3",
    ".sidebar",
    ".vertical-navbox",
    ".navbox",
    ".navbox-inner",
    ".navbox-subgroup",
    ".navbox-styles",
    ".sistersitebox",
    ".hatnote",
    ".shortdescription",
    ".ambox",
    ".tmbox",
    ".mbox-small",
    ".catlinks",
    "#toc",
    ".toc",
    "meta",
    "style",
    ".mw-empty-elt",
    ".noprint",
    ".portal",
    ".authority-control",
    ".printfooter",
  ],
  transform(root) {
    for (const backlink of Array.from(root.querySelectorAll(".mw-cite-backlink"))) {
      backlink.remove();
    }
  },
  skipTailPrune: true,
});
