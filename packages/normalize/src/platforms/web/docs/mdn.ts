import {
  compileDeclarativeRecipe,
  hostIs,
  mapCalloutClassToKind,
  replaceWithCalloutBlockquote,
} from "../../recipe-compiler";

/**
 * MDN Web Docs (`developer.mozilla.org`):
 * `.reference-layout__body` & `article.main-page-content` with `.notecard` callouts.
 */
export const mdnAdapter = compileDeclarativeRecipe({
  key: "mdn",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "developer.mozilla.org") &&
    document.querySelector(
      "article.main-page-content, .reference-layout__body, main#content .layout__body",
    ) !== null,
  rootSelectors: [
    "article.main-page-content",
    ".reference-layout__body",
    "main#content .layout__body",
  ],
  metadataSelectors: {
    title: ["main#content h1", "article.main-page-content h1", "h1"],
    publishedAt: ["footer time[datetime]", "time[datetime]"],
  },
  removeSelectors: [
    ".reference-layout__toc",
    "aside.layout__right-sidebar",
    "aside.layout__left-sidebar",
    "mdn-content-feedback",
    "mdn-placement-sidebar",
    "mdn-placement-bottom",
    ".article-footer",
    ".metadata",
    "button",
  ],
  transform(root, doc) {
    for (const card of Array.from(root.querySelectorAll(".notecard"))) {
      const kind = mapCalloutClassToKind(card.getAttribute("class") ?? "");
      replaceWithCalloutBlockquote(doc, card, kind, null);
    }
  },
  skipTailPrune: true,
});
