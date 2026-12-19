import {
  applyEmailLayers,
  applyEmailPlatformAdapter,
  EMAIL_ESP_CLEANERS,
  EMAIL_PLATFORM_ADAPTERS,
} from "./email";
import { compileDeclarativeRecipe } from "./recipe-compiler";
import type {
  ArticlePlatformApplication,
  ArticlePlatformContext,
  ArticlePlatformExtractor,
} from "./types";
import { WEB_PLATFORM_EXTRACTORS } from "./web";

export type {
  ArticlePlatformApplication,
  ArticlePlatformContext,
  ArticlePlatformExtractor,
  DeclarativePlatformRecipe,
  EmailEspCleaner,
  EmailPlatformAdapter,
  EmailPlatformContext,
  EmailPlatformResult,
} from "./types";
export { applyEmailLayers, applyEmailPlatformAdapter, EMAIL_ESP_CLEANERS, EMAIL_PLATFORM_ADAPTERS };
export { compileDeclarativeRecipe, WEB_PLATFORM_EXTRACTORS };

export function articlePlatformRule(
  application: Pick<ArticlePlatformApplication, "key" | "version">,
): string {
  return `article.site-adapter.${application.key}@${application.version}`;
}

export function applyArticlePlatformExtractor(
  context: ArticlePlatformContext,
  extractors: readonly ArticlePlatformExtractor[] = WEB_PLATFORM_EXTRACTORS,
): ArticlePlatformApplication | undefined {
  for (const extractor of extractors) {
    const applied = extractor.apply(context);
    if (applied) return applied;
  }
  return undefined;
}
