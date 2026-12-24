import type { ArticlePlatformExtractor } from "../types";
import { arxivAbsAdapter } from "./docs/arxiv-abs";
import { arxivLatexmlAdapter } from "./docs/arxiv-latexml";
import { distillAdapter } from "./docs/distill";
import { docusaurusAdapter } from "./docs/docusaurus";
import { googleDevsiteAdapter } from "./docs/google-devsite";
import { mdbookAdapter } from "./docs/mdbook";
import { mdnAdapter } from "./docs/mdn";
import { mediawikiAdapter } from "./docs/mediawiki";
import { mkdocsAdapter } from "./docs/mkdocs";
import { quartoPandocAdapter } from "./docs/quarto-pandoc";
import { sphinxAdapter } from "./docs/sphinx";
import { starlightAdapter } from "./docs/starlight";
import { vitepressAdapter } from "./docs/vitepress";
import { beehiivWebAdapter } from "./publishing/beehiiv";
import { buttondownWebAdapter } from "./publishing/buttondown";
import { ghostAdapter } from "./publishing/ghost";
import { lesswrongAdapter } from "./publishing/lesswrong";
import { mediumFullArticleAdapter } from "./publishing/medium";
import { movableTypeAdapter } from "./publishing/movable-type";
import { ssgBlogAdapter } from "./publishing/ssg-blog";
import { substackWebAdapter } from "./publishing/substack";
import { wordpressAdapter } from "./publishing/wordpress";
import { anthropicAdapter } from "./sites/anthropic";
import { ciechanowskiAdapter } from "./sites/ciechanowski";
import { cloudflareBlogAdapter } from "./sites/cloudflare-blog";
import { cooperpressWebAdapter } from "./sites/cooperpress";
import { danluuAdapter } from "./sites/danluu";
import { flyioBlogAdapter } from "./sites/flyio-blog";
import { goBlogAdapter } from "./sites/go-blog";
import { huggingfaceBlogAdapter } from "./sites/huggingface-blog";
import { jaykmodyAdapter } from "./sites/jaykmody";
import { joshComeauAdapter } from "./sites/joshwcomeau";
import { kentCDoddsAdapter } from "./sites/kentcdodds";
import { martinFowlerAdapter } from "./sites/martinfowler";
import { mitchellhAdapter } from "./sites/mitchellh";
import { openaiAdapter } from "./sites/openai";
import { overreactedAdapter } from "./sites/overreacted";
import { paulgrahamAdapter } from "./sites/paulgraham";
import { rfcMarkupAdapter } from "./docs/rfc";
import { ethereumEipAdapter, pythonPepAdapter, rustRfcAdapter, xmppXepAdapter } from "./docs/proposals";
import { aclAnthologyAdapter, iacrEprintAdapter, nistPubAdapter } from "./docs/scholarly-venues";
import { ecmarkupAdapter, webSpecAdapter } from "./docs/web-specs";
import { rfcEditorAdapter } from "./sites/rfc-editor-xml2rfc";
import { rustBlogAdapter } from "./sites/rust-blog";
import { samAltmanAdapter } from "./sites/samaltman";
import { simonWillisonAdapter } from "./sites/simonwillison";
import { siversAdapter } from "./sites/sivers";
import { stripeBlogAdapter } from "./sites/stripe-blog";
import { tailscaleBlogAdapter } from "./sites/tailscale-blog";
import { thisWeekInReactWebAdapter } from "./sites/this-week-in-react";
import { thisWeekInRustAdapter } from "./sites/this-week-in-rust";
import { typechoKexueAdapter } from "./sites/typecho-kexue";

/**
 * Ordered Tier-1 Web platform, template, documentation, and producer extractors.
 * Each site/template/framework is maintained in its own `<key>.ts` module;
 * domain-guarded and structural-component extractors run before general CMS/SSG templates.
 */
export const WEB_PLATFORM_EXTRACTORS: readonly ArticlePlatformExtractor[] = [
  // 1. Exact standards & site producers (`./sites/<key>.ts`)
  rfcEditorAdapter,
  rfcMarkupAdapter,
  webSpecAdapter,
  ecmarkupAdapter,
  iacrEprintAdapter,
  aclAnthologyAdapter,
  nistPubAdapter,
  pythonPepAdapter,
  ethereumEipAdapter,
  xmppXepAdapter,
  rustRfcAdapter,
  typechoKexueAdapter,
  cooperpressWebAdapter,
  thisWeekInRustAdapter,
  thisWeekInReactWebAdapter,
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

  // 2. Academic, documentation & wiki frameworks (`./docs/<key>.ts`)
  arxivLatexmlAdapter,
  arxivAbsAdapter,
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

  // 3. Multi-tenant newsletter, forum, CMS & SSG platforms (`./publishing/<key>.ts`)
  lesswrongAdapter,
  substackWebAdapter,
  beehiivWebAdapter,
  buttondownWebAdapter,
  ghostAdapter,
  mediumFullArticleAdapter,
  movableTypeAdapter,
  wordpressAdapter,
  ssgBlogAdapter,
];
