import { compileDeclarativeRecipe, hostIs, withDefaultByline } from "../../recipe-compiler";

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
      "a > .sr-only:not(:only-child)",
      "[data-article-hero-copy-region='meta']",
      "section#citations",
      "button",
      "[role='button']",
      "audio",
      "form",
      "a[href*='platform.openai.com/playground']",
    ],
    transform(root, doc) {
      // The hero relies on flex gaps between its links, which disappear in prose.
      for (const link of Array.from(root.querySelectorAll("[data-article-hero-copy-region='support'] a + a"))) {
        if (link.previousSibling === link.previousElementSibling) {
          link.before(doc.createTextNode(" · "));
        }
      }
    },
    skipTailPrune: true,
  }),
  "OpenAI",
);
