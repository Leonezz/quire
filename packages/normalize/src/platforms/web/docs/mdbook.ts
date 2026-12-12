import {
  compileDeclarativeRecipe,
  mapCalloutClassToKind,
  replaceWithCalloutBlockquote,
} from "../../recipe-compiler";

/**
 * Rust mdBook (`#mdbook-content main` / `#content main`):
 * powers The Rust Programming Language, Cargo Book, Rustonomicon, Tokio, and Rust ecosystem books.
 */
export const mdbookAdapter = compileDeclarativeRecipe({
  key: "mdbook",
  version: "1",
  match: ({ document }) =>
    document.querySelector(
      "#mdbook-content main, #mdbook-page-wrapper #content main, #page-wrapper.page-wrapper #content main",
    ) !== null,
  rootSelectors: ["#mdbook-content main", "#content main"],
  metadataSelectors: {
    title: ["#mdbook-content main h1", "#content main h1"],
  },
  removeSelectors: [
    ".nav-chapters",
    ".nav-wide-wrapper",
    ".buttons",
    ".fa-copy",
    "button",
    // mdBook hides these runnable example wrappers until the reader asks to show them.
    "pre > code > span.boring",
  ],
  transform(root, doc) {
    for (const hLink of Array.from(
      root.querySelectorAll("h1 > a.header, h2 > a.header, h3 > a.header, h4 > a.header"),
    )) {
      hLink.replaceWith(...Array.from(hLink.childNodes));
    }
    for (const note of Array.from(root.querySelectorAll("section.note, div.warning"))) {
      const kind = mapCalloutClassToKind(note.getAttribute("class") ?? "");
      replaceWithCalloutBlockquote(doc, note, kind, null);
    }
  },
  skipTailPrune: true,
});
