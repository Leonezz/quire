import type { ArticlePlatformExtractor } from "../types";
import { rfcEditorAdapter, typechoKexueAdapter } from "./exact-sites";
import {
  cooperpressWebAdapter,
  ghostAdapter,
  substackWebAdapter,
  thisWeekInRustAdapter,
} from "./newsletters";
import {
  cloudflareBlogAdapter,
  hugoJekyllAdapter,
  mediumFullArticleAdapter,
  wordpressAdapter,
} from "./publishing";
import {
  arxivLatexmlAdapter,
  distillAdapter,
  googleDevsiteAdapter,
  quartoPandocAdapter,
} from "./research-docs";

export const WEB_PLATFORM_EXTRACTORS: readonly ArticlePlatformExtractor[] = [
  rfcEditorAdapter,
  typechoKexueAdapter,
  cooperpressWebAdapter,
  thisWeekInRustAdapter,
  cloudflareBlogAdapter,
  arxivLatexmlAdapter,
  distillAdapter,
  googleDevsiteAdapter,
  substackWebAdapter,
  ghostAdapter,
  mediumFullArticleAdapter,
  quartoPandocAdapter,
  wordpressAdapter,
  hugoJekyllAdapter,
];
