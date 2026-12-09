import type { ReaderV2CalloutKind } from "../../../reader-document-v2-contract";
import { compileDeclarativeRecipe, hostIs, withDefaultByline } from "../../recipe-compiler";

/** Kent C. Dodds (`kentcdodds.com`) with custom `<callout-*>` elements. */
export const kentCDoddsAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "kentcdodds",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "kentcdodds.com") &&
      document.querySelector("main div.grid.grid-cols-4, main") !== null,
    rootSelectors: ["main div.grid.grid-cols-4", "main"],
    metadataSelectors: {
      title: ["header h2", "meta[property='og:title']"],
    },
    removeSelectors: ["nav", "form", "button", "a[href*='/translations']"],
    transform(root, doc) {
      for (const el of Array.from(
        root.querySelectorAll(
          "callout-danger, callout-warning, callout-info, callout-muted, callout-success",
        ),
      )) {
        const tag = el.tagName.toLowerCase();
        let kind: ReaderV2CalloutKind = "note";
        if (tag.includes("danger")) kind = "caution";
        else if (tag.includes("warning")) kind = "warning";
        else if (tag.includes("success")) kind = "tip";
        const bq = doc.createElement("blockquote");
        bq.setAttribute("data-callout", kind);
        while (el.firstChild) bq.appendChild(el.firstChild);
        el.replaceWith(bq);
      }
    },
    skipTailPrune: true,
  }),
  "Kent C. Dodds",
);
