import type { ReaderV2CalloutKind } from "../../reader-document-v2-contract";
import { compileDeclarativeRecipe, metaValue, squeeze } from "../recipe-compiler";

function mapCalloutClassToKind(rawClass: string): ReaderV2CalloutKind {
  const cls = rawClass.toLowerCase();
  if (/\b(?:danger|error|caution|critical|deprecated|failure|bug)\b/u.test(cls)) {
    return "caution";
  }
  if (/\b(?:warn|warning|attention)\b/u.test(cls)) {
    return "warning";
  }
  if (/\b(?:important|key-point)\b/u.test(cls)) {
    return "important";
  }
  if (/\b(?:tip|hint|success|check|done)\b/u.test(cls)) {
    return "tip";
  }
  return "note";
}

function replaceWithCalloutBlockquote(
  doc: Document,
  el: Element,
  kind: ReaderV2CalloutKind,
  titleEl: Element | null,
  bodyContainer?: Element | null,
) {
  const rawTitle = squeeze(titleEl?.textContent);
  titleEl?.remove();
  const bq = doc.createElement("blockquote");
  bq.setAttribute("data-callout", kind);
  if (
    rawTitle &&
    !/^(?:note|info|tip|hint|important|warning|caution|danger)$/iu.test(rawTitle)
  ) {
    const p = doc.createElement("p");
    const strong = doc.createElement("strong");
    strong.textContent = rawTitle;
    p.appendChild(strong);
    bq.appendChild(p);
  }
  const source = bodyContainer ?? el;
  while (source.firstChild) {
    bq.appendChild(source.firstChild);
  }
  el.replaceWith(bq);
}

/**
 * MkDocs & Material for MkDocs (`article.md-content__inner`):
 * powers FastAPI, Pydantic, HuggingFace guides, jxnl.co, and thousands of Python/ML docs.
 */
export const mkdocsAdapter = compileDeclarativeRecipe({
  key: "mkdocs",
  version: "1",
  match: ({ document }) =>
    document.querySelector(
      "article.md-content__inner, .md-container .md-content__inner",
    ) !== null,
  rootSelectors: ["article.md-content__inner", ".md-content__inner"],
  metadataSelectors: {
    title: ["article.md-content__inner > h1", ".md-content__inner h1"],
    byline: [".md-post__authors a", ".md-post__authors", "meta[name='author']"],
    publishedAt: [".md-post__meta time[datetime]", "time[datetime]"],
  },
  removeSelectors: [
    ".headerlink",
    ".md-content__button",
    ".md-source-file",
    ".md-feedback",
    "aside.md-post",
    "#__comments",
    "#__comment",
    ".giscus",
    "button",
  ],
  transform(root, doc) {
    for (const adm of Array.from(
      root.querySelectorAll("div.admonition, details.note, details.tip, details.warning, details.danger, details.info, details.important, details.caution, details.example, details.question"),
    )) {
      const kind = mapCalloutClassToKind(adm.getAttribute("class") ?? "");
      const titleEl = adm.querySelector(":scope > .admonition-title, :scope > summary");
      replaceWithCalloutBlockquote(doc, adm, kind, titleEl);
    }
  },
  skipTailPrune: false,
});

/**
 * Docusaurus v2 / v3 / v4 (`article .theme-doc-markdown`, `.theme-admonition`):
 * powers React, React Native, TypeScript-ESLint, Jest, Tauri v1, Redux, and Meta OSS docs.
 */
export const docusaurusAdapter = compileDeclarativeRecipe({
  key: "docusaurus",
  version: "1",
  match: ({ document }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    const htmlClass = document.documentElement?.getAttribute("class") ?? "";
    return (
      /^Docusaurus\b/iu.test(gen) ||
      /\bdocs-doc-page\b|\bdocs-version-/u.test(htmlClass) ||
      document.querySelector("article .theme-doc-markdown") !== null
    );
  },
  rootSelectors: [
    "article .theme-doc-markdown",
    "[class*='docItemContainer'] article .markdown",
    "main article",
  ],
  metadataSelectors: {
    title: ["article header h1", "article .theme-doc-markdown h1", "article h1"],
    publishedAt: [".theme-last-updated time[datetime]", "footer time[datetime]"],
  },
  removeSelectors: [
    ".hash-link",
    ".theme-doc-breadcrumbs",
    ".theme-doc-toc-mobile",
    ".theme-doc-toc-desktop",
    ".theme-doc-version-banner",
    ".theme-doc-footer",
    ".pagination-nav",
    "button",
  ],
  transform(root, doc) {
    for (const adm of Array.from(
      root.querySelectorAll(".theme-admonition, [class*='admonition_']"),
    )) {
      const kind = mapCalloutClassToKind(adm.getAttribute("class") ?? "");
      const heading = adm.querySelector("[class*='admonitionHeading']");
      heading?.querySelectorAll("svg, [class*='admonitionIcon']").forEach((s) => s.remove());
      const content = adm.querySelector("[class*='admonitionContent']");
      replaceWithCalloutBlockquote(doc, adm, kind, heading, content);
    }
  },
  skipTailPrune: true,
});

/**
 * VitePress & VuePress (`.vp-doc`, `.custom-block`, Shiki `div[class*='language-']`):
 * powers Vite, Vue, Vitest, Rollup, Pinia, VueUse, and Hono ecosystems.
 */
export const vitepressAdapter = compileDeclarativeRecipe({
  key: "vitepress",
  version: "1",
  match: ({ document }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    return (
      /^(?:VitePress|VuePress)\b/iu.test(gen) ||
      document.querySelector("#VPContent .vp-doc, main .vp-doc, .theme-default-content") !== null
    );
  },
  rootSelectors: [".vp-doc > div", ".vp-doc", ".theme-default-content"],
  metadataSelectors: {
    title: [".vp-doc h1", ".theme-default-content h1"],
    publishedAt: [".VPLastUpdated time[datetime]", ".last-updated time[datetime]"],
  },
  removeSelectors: [
    ".header-anchor",
    "button.copy",
    ".VPDocFooter",
    ".prev-next",
    ".edit-link",
    ".table-of-contents",
  ],
  transform(root, doc) {
    // Propagate language class from VitePress `div.language-<lang>` wrapper onto `<pre><code>` and strip `span.lang`.
    for (const codeWrap of Array.from(root.querySelectorAll("div[class*='language-']"))) {
      const cls = codeWrap.getAttribute("class") ?? "";
      const langMatch = /\blanguage-([a-z0-9_+-]+)\b/iu.exec(cls);
      const lang = langMatch?.[1];
      codeWrap.querySelectorAll(":scope > span.lang, :scope > button.copy").forEach((n) => n.remove());
      if (lang) {
        const target = codeWrap.querySelector("pre code") ?? codeWrap.querySelector("pre");
        if (target && !/\blanguage-/u.test(target.getAttribute("class") ?? "")) {
          const existing = target.getAttribute("class");
          target.setAttribute("class", existing ? `${existing} language-${lang}` : `language-${lang}`);
        }
      }
    }
    for (const block of Array.from(root.querySelectorAll(".custom-block"))) {
      const kind = mapCalloutClassToKind(block.getAttribute("class") ?? "");
      const titleEl = block.querySelector(":scope > .custom-block-title, :scope > summary");
      replaceWithCalloutBlockquote(doc, block, kind, titleEl);
    }
  },
  skipTailPrune: true,
});

/**
 * Astro Starlight (`.sl-markdown-content`, `aside.starlight-aside`):
 * powers Cloudflare Docs, Astro Docs, Biome, and modern developer portals.
 */
export const starlightAdapter = compileDeclarativeRecipe({
  key: "starlight",
  version: "1",
  match: ({ document }) =>
    document.querySelector(".sl-markdown-content") !== null,
  rootSelectors: [".sl-markdown-content"],
  metadataSelectors: {
    title: ["h1#_top", ".content-panel h1"],
    publishedAt: ["footer time[datetime]", "time[datetime]"],
  },
  removeSelectors: [
    ".sl-anchor-link",
    ".sr-only",
    ".expressive-code .copy",
    "figcaption.header",
    "button",
  ],
  transform(root, doc) {
    for (const aside of Array.from(root.querySelectorAll("aside.starlight-aside"))) {
      const kind = mapCalloutClassToKind(aside.getAttribute("class") ?? "");
      const titleEl = aside.querySelector(".starlight-aside__title");
      titleEl?.querySelectorAll("svg").forEach((s) => s.remove());
      const content = aside.querySelector(".starlight-aside__content");
      replaceWithCalloutBlockquote(doc, aside, kind, titleEl, content);
    }
  },
  skipTailPrune: true,
});

/**
 * Rust mdBook (`#mdbook-content main` / `#content main`):
 * powers The Rust Programming Language, Cargo Book, Rustonomicon, Tokio, and Rust ecosystem books.
 */
export const mdbookAdapter = compileDeclarativeRecipe({
  key: "mdbook",
  version: "1",
  match: ({ document }) =>
    document.querySelector(
      "#mdbook-content main, #mdbook-page-wrapper #content main, #page-wrapper.page-wrapper #content main",
    ) !== null,
  rootSelectors: ["#mdbook-content main", "#content main"],
  metadataSelectors: {
    title: ["#mdbook-content main h1", "#content main h1"],
  },
  removeSelectors: [
    ".nav-chapters",
    ".nav-wide-wrapper",
    ".buttons",
    ".fa-copy",
    "button",
  ],
  transform(root, doc) {
    for (const hLink of Array.from(root.querySelectorAll("h1 > a.header, h2 > a.header, h3 > a.header, h4 > a.header"))) {
      hLink.replaceWith(...Array.from(hLink.childNodes));
    }
    for (const note of Array.from(root.querySelectorAll("section.note, div.warning"))) {
      const kind = mapCalloutClassToKind(note.getAttribute("class") ?? "");
      replaceWithCalloutBlockquote(doc, note, kind, null);
    }
  },
  skipTailPrune: true,
});

/**
 * Sphinx documentation (ReadTheDocs, Furo, PyData, Python Official Docs):
 * powers docs.python.org, PyTorch docs, NumPy, SciPy, LLVM, and Linux kernel docs.
 */
export const sphinxAdapter = compileDeclarativeRecipe({
  key: "sphinx",
  version: "1",
  match: ({ document }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    return (
      /\bsphinx\b/iu.test(gen) ||
      document.querySelector(
        "div.sphinxsidebar, .bd-article-container article.bd-article, div.document div.body a.headerlink, article[role='main'] a.headerlink",
      ) !== null
    );
  },
  rootSelectors: [
    ".bd-article-container article.bd-article",
    "article[role='main']",
    "div.document div.body[role='main']",
    "div.document div.body",
  ],
  metadataSelectors: {
    title: [
      ".bd-article h1",
      "article[role='main'] h1",
      "div.document div.body h1",
    ],
  },
  removeSelectors: [
    "a.headerlink",
    ".sphinxsidebar",
    ".clearer",
    "button.copybtn",
    ".prev-next-area",
    ".rst-footer-buttons",
  ],
  transform(root, doc) {
    for (const h1 of Array.from(root.querySelectorAll("h1"))) {
      h1.textContent = squeeze(h1.textContent).replace(/[¶#]+$/u, "").trim();
    }
    for (const adm of Array.from(root.querySelectorAll("div.admonition"))) {
      const kind = mapCalloutClassToKind(adm.getAttribute("class") ?? "");
      const titleEl = adm.querySelector(":scope > p.admonition-title");
      replaceWithCalloutBlockquote(doc, adm, kind, titleEl);
    }
  },
  skipTailPrune: true,
});

/**
 * MDN Web Docs (`developer.mozilla.org`):
 * `.reference-layout__body` & `article.main-page-content` with `.notecard` callouts.
 */
export const mdnAdapter = compileDeclarativeRecipe({
  key: "mdn",
  version: "1",
  match: ({ document, source }) => {
    const host = source.hostname.toLowerCase();
    return (
      (host === "developer.mozilla.org" || host.endsWith(".developer.mozilla.org")) &&
      document.querySelector(
        "article.main-page-content, .reference-layout__body, main#content .layout__body",
      ) !== null
    );
  },
  rootSelectors: [
    "article.main-page-content",
    ".reference-layout__body",
    "main#content .layout__body",
  ],
  metadataSelectors: {
    title: ["main#content h1", "article.main-page-content h1", "h1"],
    publishedAt: ["footer time[datetime]", "time[datetime]"],
  },
  removeSelectors: [
    ".reference-layout__toc",
    "aside.layout__right-sidebar",
    "aside.layout__left-sidebar",
    "mdn-content-feedback",
    "mdn-placement-sidebar",
    "mdn-placement-bottom",
    ".article-footer",
    ".metadata",
    "button",
  ],
  transform(root, doc) {
    for (const card of Array.from(root.querySelectorAll(".notecard"))) {
      const kind = mapCalloutClassToKind(card.getAttribute("class") ?? "");
      replaceWithCalloutBlockquote(doc, card, kind, null);
    }
  },
  skipTailPrune: true,
});

/**
 * MediaWiki & Wikipedia (`#mw-content-text .mw-parser-output`):
 * strips infoboxes, navboxes, hatnotes, `[edit]` links, and citation backlink clutter.
 */
export const mediawikiAdapter = compileDeclarativeRecipe({
  key: "mediawiki",
  version: "1",
  match: ({ document }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    return (
      /^MediaWiki\b/iu.test(gen) ||
      document.querySelector("#mw-content-text .mw-parser-output") !== null
    );
  },
  rootSelectors: ["#mw-content-text .mw-parser-output"],
  metadataSelectors: {
    title: ["h1#firstHeading", "#firstHeading"],
  },
  removeSelectors: [
    ".mw-editsection",
    ".infobox",
    ".infobox_v3",
    ".sidebar",
    ".vertical-navbox",
    ".navbox",
    ".navbox-inner",
    ".navbox-subgroup",
    ".navbox-styles",
    ".sistersitebox",
    ".hatnote",
    ".shortdescription",
    ".ambox",
    ".tmbox",
    ".mbox-small",
    ".catlinks",
    "#toc",
    ".toc",
    "meta",
    "style",
    ".mw-empty-elt",
    ".noprint",
    ".portal",
    ".authority-control",
    ".printfooter",
  ],
  transform(root) {
    for (const backlink of Array.from(root.querySelectorAll(".mw-cite-backlink"))) {
      backlink.remove();
    }
  },
  skipTailPrune: true,
});
