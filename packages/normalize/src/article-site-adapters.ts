import {
  applyArticlePlatformExtractor,
  articlePlatformRule,
  type ArticlePlatformApplication,
  type ArticlePlatformContext,
  type ArticlePlatformExtractor,
} from "./platforms/registry";

export type ArticleSiteAdapterContext = ArticlePlatformContext;
export type ArticleSiteAdapterApplication = ArticlePlatformApplication;
export type ArticleSiteAdapter = ArticlePlatformExtractor;

export const articleSiteAdapterRule = articlePlatformRule;
export const applyArticleSiteAdapter = applyArticlePlatformExtractor;
