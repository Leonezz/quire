import {
  cooperpressPublicationOf,
  matchesCooperpressIssue,
  transformCooperpressIssueDom,
} from "../../producers/cooperpress";
import { compileDeclarativeRecipe } from "../../recipe-compiler";
import type { ArticlePlatformExtractor } from "../../types";

const cooperpressDeclarative = compileDeclarativeRecipe({
  key: "cooperpress",
  version: "1",
  match: ({ document, source }) =>
    matchesCooperpressIssue(document, source.hostname),
  rootSelectors: ["#content", "main", "body"],
  metadataSelectors: {
    title: [
      "meta[property='og:title']",
      "meta[name='twitter:title']",
      "h1",
      "title",
    ],
    byline: ["meta[property='og:site_name']"],
  },
  transform(root, doc) {
    transformCooperpressIssueDom(root, doc);
  },
  skipTailPrune: true,
});

export const cooperpressWebAdapter: ArticlePlatformExtractor = {
  key: "cooperpress",
  version: "1",
  apply(ctx) {
    const applied = cooperpressDeclarative.apply(ctx);
    if (!applied) return undefined;
    const byline = applied.byline ?? cooperpressPublicationOf(ctx.source.hostname);
    return byline ? { ...applied, byline } : applied;
  },
};
