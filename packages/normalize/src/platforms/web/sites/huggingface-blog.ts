import { compileDeclarativeRecipe, hostIs } from "../../recipe-compiler";

/** Hugging Face Blog (`huggingface.co/blog/...`). */
export const huggingfaceBlogAdapter = compileDeclarativeRecipe({
  key: "huggingface-blog",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "huggingface.co") &&
    source.pathname.startsWith("/blog/") &&
    document.querySelector(".blog-content") !== null,
  rootSelectors: [".blog-content"],
  metadataSelectors: {
    title: [".blog-content h1", "main h1"],
    publishedAt: ["time[datetime]"],
  },
  removeSelectors: ["button", ".not-prose", "a[href='/blog']"],
  skipTailPrune: true,
});
