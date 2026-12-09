import type { ReaderV2CalloutKind } from "../../../reader-document-v2-contract";
import { compileDeclarativeRecipe, metaValue, squeeze } from "../../recipe-compiler";

function quartoCalloutKind(el: Element): ReaderV2CalloutKind {
  const cls = (el.getAttribute("class") ?? "").toLowerCase();
  if (cls.includes("warning")) return "warning";
  if (cls.includes("caution") || cls.includes("danger") || cls.includes("important")) {
    return cls.includes("important") ? "important" : "caution";
  }
  if (cls.includes("tip")) return "tip";
  return "note";
}

export const quartoPandocAdapter = compileDeclarativeRecipe({
  key: "quarto-pandoc",
  version: "1",
  match: ({ document }) => {
    const gen = (metaValue(document, "meta[name='generator']") ?? "").toLowerCase();
    return (
      document.querySelector("#quarto-document-content") !== null ||
      gen.startsWith("quarto") ||
      gen === "pandoc"
    );
  },
  rootSelectors: ["#quarto-document-content", "main.content", ".main-container", "body"],
  metadataSelectors: {
    title: ["h1.title", "#title-block-header h1", "h1"],
    byline: [".quarto-title-meta-contents p", ".author", "meta[name='author']"],
  },
  removeSelectors: [
    "#TOC",
    "nav#TOC",
    "#quarto-margin-sidebar",
    "#quarto-sidebar",
    ".code-copy-button",
    "header#title-block-header",
    ".quarto-categories",
    ".quarto-title-meta",
  ],
  leadSelectors: {
    subtitle: [
      "header#title-block-header .subtitle",
      "header#title-block-header .description",
    ],
  },
  transform(root, doc) {
    for (const callout of Array.from(root.querySelectorAll("div.callout"))) {
      const kind = quartoCalloutKind(callout);
      const header = squeeze(
        callout.querySelector(".callout-header, .callout-title-container")?.textContent,
      );
      const bodyEl = callout.querySelector(".callout-body-container, .callout-body") ?? callout;
      const bq = doc.createElement("blockquote");
      bq.setAttribute("data-callout", kind);
      if (header && !/^(?:note|tip|important|warning|caution)$/iu.test(header)) {
        const p = doc.createElement("p");
        const strong = doc.createElement("strong");
        strong.textContent = header;
        p.appendChild(strong);
        bq.appendChild(p);
      }
      for (const child of Array.from(bodyEl.childNodes)) {
        bq.appendChild(child.cloneNode(true));
      }
      callout.replaceWith(bq);
    }
  },
  skipTailPrune: true,
});
