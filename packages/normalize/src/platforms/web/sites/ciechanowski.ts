import { compileDeclarativeRecipe, hostIs } from "../../recipe-compiler";

/** Bartosz Ciechanowski interactive visual essays (`ciechanow.ski`). */
export const ciechanowskiAdapter = compileDeclarativeRecipe({
  key: "ciechanowski",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "ciechanow.ski") &&
    document.querySelector("#content .article") !== null,
  rootSelectors: ["#content .article"],
  metadataSelectors: {
    title: ["h1.post_title"],
    byline: ["meta[name='author']"],
    publishedAt: [".post_date"],
  },
  transform(root, doc) {
    // These are two complete versions of the example, including different time intervals.
    for (const metric of Array.from(root.querySelectorAll(".imperial_word + .metric_word"))) {
      metric.previousElementSibling?.remove();
    }
    for (const control of Array.from(root.querySelectorAll("a[href='#'][onclick]"))) {
      control.replaceWith(...Array.from(control.childNodes));
    }
    // Reuse the interactive figure pass to link each script-only drawing to its original location.
    for (const drawer of Array.from(root.querySelectorAll(".drawer_container[id]"))) {
      if (drawer.childElementCount || drawer.textContent?.trim()) continue;
      const figure = doc.createElement("d-figure");
      figure.id = drawer.id;
      drawer.replaceWith(figure);
    }
  },
  skipTailPrune: true,
});
