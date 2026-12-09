import { compileDeclarativeRecipe, squeeze } from "../../recipe-compiler";

export const distillAdapter = compileDeclarativeRecipe({
  key: "distill",
  version: "1",
  match: ({ document }) => document.querySelector("d-article") !== null,
  rootSelectors: ["d-article"],
  metadataSelectors: {
    title: ["d-title h1", "h1"],
    byline: ["d-byline .authors a", "d-byline .author"],
  },
  leadSelectors: {
    subtitle: ["d-title p"],
  },
  transform(root, doc, { document }) {
    const footnotes = Array.from(root.querySelectorAll("d-footnote"));
    if (footnotes.length > 0) {
      const section = doc.createElement("section");
      section.setAttribute("class", "footnotes");
      const ol = doc.createElement("ol");
      footnotes.forEach((fn, index) => {
        const num = index + 1;
        const id = `distill-fn-${num}`;
        const li = doc.createElement("li");
        li.setAttribute("id", id);
        li.innerHTML = fn.innerHTML;
        ol.appendChild(li);

        const sup = doc.createElement("sup");
        const a = doc.createElement("a");
        a.setAttribute("href", `#${id}`);
        a.setAttribute("data-footnote-ref", "");
        a.textContent = String(num);
        sup.appendChild(a);
        fn.replaceWith(sup);
      });
      section.appendChild(ol);
      root.appendChild(section);
    }

    const citationList = document.querySelector("d-citation-list, d-appendix .citation-list");
    if (citationList && squeeze(citationList.textContent).length > 0) {
      const bib = doc.createElement("section");
      bib.setAttribute("class", "references");
      bib.innerHTML = citationList.innerHTML;
      root.appendChild(bib);
    }
  },
  skipTailPrune: true,
});
