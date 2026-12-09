import { compileDeclarativeRecipe, hostIs } from "../../recipe-compiler";

export const buttondownWebAdapter = compileDeclarativeRecipe({
  key: "buttondown",
  version: "1",
  match: ({ document, source }) =>
    (hostIs(source, "buttondown.com") || hostIs(source, "buttondown.email")) &&
    document.querySelector(".email-body, article .body, .archive-email") !== null,
  rootSelectors: [".email-body", ".archive-email", "article .body"],
  metadataSelectors: {
    title: ["h1", "meta[property='og:title']"],
    publishedAt: ["time[datetime]", "meta[property='article:published_time']"],
  },
  removeSelectors: [".buttondown-footer", "form", "button", "footer"],
  skipTailPrune: true,
});
