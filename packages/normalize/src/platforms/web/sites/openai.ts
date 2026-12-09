import { compileDeclarativeRecipe, hostIs, squeeze, withDefaultByline } from "../../recipe-compiler";

/** OpenAI Research & Index (`openai.com/index/...`, `openai.com/.../index/...`). */
export const openaiAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "openai",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "openai.com") &&
      document.querySelector("main#main article, main article") !== null,
    rootSelectors: ["main#main article", "main article"],
    metadataSelectors: {
      title: ["main#main article h1", "main article h1"],
      publishedAt: ["main article time[datetime]", "meta[property='article:published_time']"],
    },
    removeSelectors: [
      "nav",
      "section#citations",
      "button",
      "[role='button']",
      "audio",
      "form",
      "a[href*='platform.openai.com/playground']",
    ],
    transform(root) {
      const h1 = root.querySelector("h1");
      if (!h1) return;
      // Strip hero date/category eyebrow elements placed above <h1> inside the hero header.
      for (const el of Array.from(root.querySelectorAll("p, time, span, div"))) {
        if (!(el.compareDocumentPosition(h1) & 4)) continue;
        if (el.contains(h1)) continue;
        if (squeeze(el.textContent).length < 80 && !el.querySelector("img, figure")) {
          el.remove();
        }
      }
    },
    skipTailPrune: true,
  }),
  "OpenAI",
);
