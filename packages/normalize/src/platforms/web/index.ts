import type { ArticlePlatformExtractor } from "../types";
import {
  docusaurusAdapter,
  mdbookAdapter,
  mdnAdapter,
  mediawikiAdapter,
  mkdocsAdapter,
  sphinxAdapter,
  starlightAdapter,
  vitepressAdapter,
} from "./docs-frameworks";
import {
  anthropicAdapter,
  ciechanowskiAdapter,
  danluuAdapter,
  flyioBlogAdapter,
  goBlogAdapter,
  huggingfaceBlogAdapter,
  jaykmodyAdapter,
  joshComeauAdapter,
  kentCDoddsAdapter,
  martinFowlerAdapter,
  mitchellhAdapter,
  openaiAdapter,
  overreactedAdapter,
  paulgrahamAdapter,
  rustBlogAdapter,
  samAltmanAdapter,
  simonWillisonAdapter,
  siversAdapter,
  stripeBlogAdapter,
  tailscaleBlogAdapter,
} from "./engineering-blogs";
import { rfcEditorAdapter, typechoKexueAdapter } from "./exact-sites";
import {
  beehiivWebAdapter,
  buttondownWebAdapter,
  cooperpressWebAdapter,
  ghostAdapter,
  lesswrongAdapter,
  substackWebAdapter,
  thisWeekInRustAdapter,
} from "./newsletters";
import {
  cloudflareBlogAdapter,
  hugoJekyllAdapter,
  mediumFullArticleAdapter,
  movableTypeAdapter,
  wordpressAdapter,
} from "./publishing";
import {
  arxivLatexmlAdapter,
  distillAdapter,
  googleDevsiteAdapter,
  quartoPandocAdapter,
} from "./research-docs";

/**
 * Ordered Tier-1 Web platform, template, documentation, and producer extractors.
 * Domain-guarded and structural-component extractors run before general CMS/SSG templates.
 */
export const WEB_PLATFORM_EXTRACTORS: readonly ArticlePlatformExtractor[] = [
  // 1. Exact standards & site producers
  rfcEditorAdapter,
  typechoKexueAdapter,
  cooperpressWebAdapter,
  thisWeekInRustAdapter,
  cloudflareBlogAdapter,
  openaiAdapter,
  anthropicAdapter,
  huggingfaceBlogAdapter,
  goBlogAdapter,
  rustBlogAdapter,
  tailscaleBlogAdapter,
  stripeBlogAdapter,
  flyioBlogAdapter,
  martinFowlerAdapter,
  simonWillisonAdapter,
  paulgrahamAdapter,
  danluuAdapter,
  ciechanowskiAdapter,
  joshComeauAdapter,
  overreactedAdapter,
  kentCDoddsAdapter,
  mitchellhAdapter,
  jaykmodyAdapter,
  siversAdapter,
  samAltmanAdapter,

  // 2. Academic, documentation & wiki frameworks
  arxivLatexmlAdapter,
  distillAdapter,
  googleDevsiteAdapter,
  quartoPandocAdapter,
  mediawikiAdapter,
  mdnAdapter,
  mkdocsAdapter,
  docusaurusAdapter,
  vitepressAdapter,
  starlightAdapter,
  mdbookAdapter,
  sphinxAdapter,

  // 3. Newsletter & forum platforms
  lesswrongAdapter,
  substackWebAdapter,
  beehiivWebAdapter,
  buttondownWebAdapter,
  ghostAdapter,
  mediumFullArticleAdapter,

  // 4. General CMS & static-site generator templates
  movableTypeAdapter,
  wordpressAdapter,
  hugoJekyllAdapter,
];
