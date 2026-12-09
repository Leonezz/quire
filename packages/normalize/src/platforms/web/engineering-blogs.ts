import type { ReaderV2CalloutKind } from "../../reader-document-v2-contract";
import { compileDeclarativeRecipe, firstText, metaValue, squeeze } from "../recipe-compiler";
import type { ArticlePlatformApplication, ArticlePlatformExtractor } from "../types";

function hostIs(source: URL, domain: string): boolean {
  const h = source.hostname.toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}

function withDefaultByline(
  extractor: ArticlePlatformExtractor,
  defaultByline: string,
): ArticlePlatformExtractor {
  return {
    key: extractor.key,
    version: extractor.version,
    apply(ctx): ArticlePlatformApplication | undefined {
      const applied = extractor.apply(ctx);
      if (!applied) return undefined;
      return applied.byline ? applied : { ...applied, byline: defaultByline };
    },
  };
}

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
      "section#citations",
      "button",
      "[role='button']",
      "audio",
      "form",
      "a[href*='platform.openai.com/playground']",
    ],
    transform(root) {
      const h1 = root.querySelector("h1");
      if (!h1) return;
      // Strip hero date/category eyebrow elements placed above <h1> inside the hero header.
      for (const el of Array.from(root.querySelectorAll("p, time, span, div"))) {
        if (!(el.compareDocumentPosition(h1) & 4)) continue;
        if (el.contains(h1)) continue;
        if (squeeze(el.textContent).length < 80 && !el.querySelector("img, figure")) {
          el.remove();
        }
      }
    },
    skipTailPrune: true,
  }),
  "OpenAI",
);

/** Anthropic Research, Engineering & News (`anthropic.com/research/...`, `anthropic.com/engineering/...`). */
export const anthropicAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "anthropic",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "anthropic.com") &&
      document.querySelector("main#main-content article, [class*='PostDetail']") !== null,
    rootSelectors: [
      "main#main-content article article",
      "[class*='Body-module'][class*='__body']",
      "main#main-content article",
    ],
    metadataSelectors: {
      title: ["h1[class*='PostDetail']", "main#main-content h1"],
      publishedAt: ["main#main-content time[datetime]", "meta[property='article:published_time']"],
    },
    removeSelectors: [
      "section[class*='LandingPageSection']",
      "[class*='LinkGrid']",
      "nav",
      "button",
      "form",
    ],
    skipTailPrune: true,
  }),
  "Anthropic",
);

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

/** Official Go Blog (`go.dev/blog/...`). */
export const goBlogAdapter: ArticlePlatformExtractor = {
  key: "go-blog",
  version: "1",
  apply({ document, source }) {
    if (
      !hostIs(source, "go.dev") ||
      !source.pathname.startsWith("/blog/") ||
      !document.querySelector("div.Article")
    ) {
      return undefined;
    }
    let byline: string | undefined;
    let publishedAt: string | undefined;
    const authorEl = document.querySelector("div.Article p.author");
    if (authorEl) {
      const lines = (authorEl.innerHTML ?? "")
        .split(/<br\s*\/?>/iu)
        .map((part) => squeeze(part.replace(/<[^>]+>/gu, " ")))
        .filter(Boolean);
      if (lines.length >= 2) {
        byline = lines[0];
        publishedAt = lines[1];
      } else {
        const raw = squeeze(authorEl.textContent);
        const m = /^(.+?)\s+(\d{1,2}\s+[A-Z][a-z]+\s+\d{4})$/u.exec(raw);
        if (m) {
          byline = m[1];
          publishedAt = m[2];
        } else if (raw) {
          byline = raw;
        }
      }
    }

    const recipe = compileDeclarativeRecipe({
      key: "go-blog",
      version: "1",
      match: () => true,
      rootSelectors: ["div.Article > div.markdown", "div.Article"],
      metadataSelectors: {
        title: ["div.Article h1:not(.small)"],
      },
      removeSelectors: ["p.author", "#blogheading", ".prevnext"],
      skipTailPrune: true,
    });
    const applied = recipe.apply({ document, source });
    if (!applied) return undefined;
    return {
      ...applied,
      ...(byline ? { byline } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    };
  },
};

/** Official Rust Blog (`blog.rust-lang.org`). */
export const rustBlogAdapter: ArticlePlatformExtractor = {
  key: "rust-blog",
  version: "1",
  apply({ document, source }) {
    if (
      !hostIs(source, "blog.rust-lang.org") ||
      !document.querySelector("div.post")
    ) {
      return undefined;
    }
    let byline: string | undefined;
    let publishedAt: string | undefined;
    const metaText = squeeze(document.querySelector(".publish-date-author")?.textContent);
    if (metaText) {
      const parts = metaText.split(/\s*[·•|]\s*/u).filter(Boolean);
      if (parts.length >= 2) {
        publishedAt = parts[0];
        byline = parts.slice(1).join(", ").replace(/^by\s+/iu, "");
      }
    }
    const recipe = compileDeclarativeRecipe({
      key: "rust-blog",
      version: "1",
      match: () => true,
      rootSelectors: ["div.post"],
      metadataSelectors: {
        title: [
          "header h1",
          "section.white h1",
          "h2.post-title",
          "meta[property='og:title']",
        ],
      },
      skipTailPrune: true,
    });
    const applied = recipe.apply({ document, source });
    if (!applied) return undefined;
    return {
      ...applied,
      ...(byline ? { byline } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    };
  },
};

/** Tailscale Engineering Blog (`tailscale.com/blog/...`). */
export const tailscaleBlogAdapter = compileDeclarativeRecipe({
  key: "tailscale-blog",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "tailscale.com") &&
    source.pathname.startsWith("/blog/") &&
    document.querySelector(".blog-content-prose, main article") !== null,
  rootSelectors: [".blog-content-prose", "main article"],
  metadataSelectors: {
    title: ["main h1", "h1"],
    byline: ["a[href*='/blog/author/']", "meta[name='author']"],
    publishedAt: ["time[datetime]", "meta[property='article:published_time']"],
  },
  removeSelectors: ["nav", "aside", "form", "button"],
  skipTailPrune: true,
});

/** Stripe Engineering Blog (`stripe.com/blog/...`). */
export const stripeBlogAdapter = compileDeclarativeRecipe({
  key: "stripe-blog",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "stripe.com") &&
    source.pathname.startsWith("/blog/") &&
    document.querySelector("section.BlogPost__body, article.BlogPost") !== null,
  rootSelectors: ["section.BlogPost__body", "article.BlogPost"],
  metadataSelectors: {
    title: ["h1.BlogPost__title"],
    byline: [".BlogPost__authorName", ".BlogPost__authorList a", ".BlogPost__authorList"],
    publishedAt: ["time.BlogPostDate[datetime]", "time[datetime]"],
  },
  removeSelectors: [
    ".BlogPost__sidebar",
    ".BlogPost__footer",
    "aside",
    "nav",
    "form",
    "button",
  ],
  transform(root, doc) {
    // Stripe renders code blocks inside `<div class="CodeEditor" aria-hidden="true">` with raw source in `[data-js-target='CodeEditor.finalCode']`.
    for (const editor of Array.from(root.querySelectorAll(".CodeEditor"))) {
      const lang = squeeze(editor.getAttribute("data-js-language-mode")).toLowerCase();
      const finalCode = editor.querySelector("[data-js-target='CodeEditor.finalCode']");
      const rawCode = (finalCode?.textContent ?? "").replace(/^\n+|\s+$/gu, "");
      if (!rawCode) continue;
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      if (lang) code.setAttribute("class", `language-${lang}`);
      code.textContent = rawCode;
      pre.appendChild(code);
      (editor.closest(".BlogBodyCodeSnippet") ?? editor).replaceWith(pre);
    }
  },
  skipTailPrune: true,
});

/** Fly.io Engineering Blog (`fly.io/blog/...`). */
export const flyioBlogAdapter = compileDeclarativeRecipe({
  key: "flyio-blog",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "fly.io") &&
    source.pathname.startsWith("/blog/") &&
    document.querySelector("main article") !== null,
  rootSelectors: ["main article > section", "main article"],
  metadataSelectors: {
    title: ["main h1", "h1"],
    byline: ["a[href*='/blog/authors/']", "dl dd a", "meta[name='author']"],
    publishedAt: ["time[datetime]"],
  },
  removeSelectors: ["aside", "nav", "form", "button"],
  skipTailPrune: true,
});

/** Martin Fowler (`martinfowler.com`). */
export const martinFowlerAdapter = compileDeclarativeRecipe({
  key: "martinfowler",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "martinfowler.com") &&
    document.querySelector("article .paperBody, main article") !== null,
  rootSelectors: ["article .paperBody", "main article"],
  metadataSelectors: {
    title: ["main h1", "article h1"],
    byline: [".author a", ".author", "meta[name='author']"],
    publishedAt: ["p.date"],
  },
  removeSelectors: [
    ".furtherReading",
    ".similar-articles",
    ".topBox",
    ".author-photo",
    ".shares",
  ],
  skipTailPrune: true,
});

/** Simon Willison's Weblog & TIL (`simonwillison.net`). */
export const simonWillisonAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "simonwillison",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "simonwillison.net") &&
      document.querySelector("div.entry.entryPage, div.til-body") !== null,
    rootSelectors: ["div.entry.entryPage", "div.til-body"],
    metadataSelectors: {
      title: ["div.entry.entryPage h2", "meta[property='og:title']"],
      byline: ["meta[name='author']"],
      publishedAt: ["p.mobile-date"],
    },
    removeSelectors: [
      ".entryFooter",
      ".prevnext",
      "#hire-me",
      ".eads",
      ".elsewhere-in-this-issue",
    ],
    skipTailPrune: true,
  }),
  "Simon Willison",
);

/** Paul Graham Essays (`paulgraham.com`). */
export const paulgrahamAdapter: ArticlePlatformExtractor = {
  key: "paulgraham",
  version: "1",
  apply({ document, source }) {
    if (!hostIs(source, "paulgraham.com")) return undefined;
    const innerTables = Array.from(document.querySelectorAll("table table"));
    let bestTable: Element | undefined;
    let bestLen = 0;
    for (const table of innerTables) {
      if (table.querySelector("table")) continue;
      const len = squeeze(table.textContent).length;
      if (len > bestLen) {
        bestLen = len;
        bestTable = table;
      }
    }
    if (!bestTable || bestLen < 200) return undefined;

    const clone = bestTable.cloneNode(true) as Element;
    clone.querySelectorAll("script, style").forEach((s) => s.remove());
    const title =
      squeeze(document.title) ||
      squeeze(document.querySelector("td img[alt]")?.getAttribute("alt")) ||
      undefined;

    return {
      key: "paulgraham",
      version: "1",
      content: `<article data-platform-adapter="paulgraham">${clone.outerHTML}</article>`,
      ...(title ? { title } : {}),
      byline: "Paul Graham",
      skipTailPrune: true,
    };
  },
};

/** Dan Luu (`danluu.com`). */
export const danluuAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "danluu",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "danluu.com") && document.querySelector("main") !== null,
    rootSelectors: ["main"],
    metadataSelectors: {
      title: ["main h1", "title"],
    },
    removeSelectors: ["footer", "nav"],
    skipTailPrune: true,
  }),
  "Dan Luu",
);

/** Bartosz Ciechanowski interactive visual essays (`ciechanow.ski`). */
export const ciechanowskiAdapter = compileDeclarativeRecipe({
  key: "ciechanowski",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "ciechanow.ski") &&
    document.querySelector("#content .article") !== null,
  rootSelectors: ["#content .article"],
  metadataSelectors: {
    title: ["h1.post_title"],
    byline: ["meta[name='author']"],
    publishedAt: [".post_date"],
  },
  skipTailPrune: true,
});

/** Josh W. Comeau interactive React/CSS tutorials (`joshwcomeau.com`). */
export const joshComeauAdapter = compileDeclarativeRecipe({
  key: "joshwcomeau",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "joshwcomeau.com") &&
    document.querySelector("main > article") !== null,
  rootSelectors: ["main > article"],
  metadataSelectors: {
    title: ["main h1", "meta[property='og:title']"],
    byline: ["meta[name='author']"],
  },
  removeSelectors: [
    "aside[aria-label*='Table of Contents' i]",
    "nav",
    "form",
    "button",
  ],
  transform(root) {
    const last = root.lastElementChild;
    if (last && /^last updated on/iu.test(squeeze(last.textContent))) {
      last.remove();
    }
  },
  skipTailPrune: false,
});

/** Dan Abramov's Overreacted (`overreacted.io`). */
export const overreactedAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "overreacted",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "overreacted.io") &&
      document.querySelector("article .markdown, main article") !== null,
    rootSelectors: ["article .markdown", "main article"],
    metadataSelectors: {
      title: ["article h1"],
      publishedAt: ["article time[datetime]"],
    },
    removeSelectors: ["footer", "nav", "button"],
    skipTailPrune: false,
  }),
  "Dan Abramov",
);

/** Kent C. Dodds (`kentcdodds.com`) with custom `<callout-*>` elements. */
export const kentCDoddsAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "kentcdodds",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "kentcdodds.com") &&
      document.querySelector("main div.grid.grid-cols-4, main") !== null,
    rootSelectors: ["main div.grid.grid-cols-4", "main"],
    metadataSelectors: {
      title: ["header h2", "meta[property='og:title']"],
    },
    removeSelectors: ["nav", "form", "button", "a[href*='/translations']"],
    transform(root, doc) {
      for (const el of Array.from(
        root.querySelectorAll(
          "callout-danger, callout-warning, callout-info, callout-muted, callout-success",
        ),
      )) {
        const tag = el.tagName.toLowerCase();
        let kind: ReaderV2CalloutKind = "note";
        if (tag.includes("danger")) kind = "caution";
        else if (tag.includes("warning")) kind = "warning";
        else if (tag.includes("success")) kind = "tip";
        const bq = doc.createElement("blockquote");
        bq.setAttribute("data-callout", kind);
        while (el.firstChild) bq.appendChild(el.firstChild);
        el.replaceWith(bq);
      }
    },
    skipTailPrune: true,
  }),
  "Kent C. Dodds",
);

/** Mitchell Hashimoto (`mitchellh.com`). */
export const mitchellhAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "mitchellh",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "mitchellh.com") &&
      document.querySelector("main .prose") !== null,
    rootSelectors: ["main .prose"],
    metadataSelectors: {
      title: ["meta[property='og:title']"],
      publishedAt: ["meta[property='article:published_time']", "time[datetime]"],
    },
    skipTailPrune: true,
  }),
  "Mitchell Hashimoto",
);

/** Jay Mody (`jaykmody.com`). */
export const jaykmodyAdapter: ArticlePlatformExtractor = {
  key: "jaykmody",
  version: "1",
  apply({ document, source }) {
    if (!hostIs(source, "jaykmody.com") || !document.querySelector("main")) {
      return undefined;
    }
    const recipe = compileDeclarativeRecipe({
      key: "jaykmody",
      version: "1",
      match: () => true,
      rootSelectors: ["main"],
      metadataSelectors: {
        title: ["main h1"],
      },
      removeSelectors: ["nav", "footer", "#toc", ".toc", "button"],
      skipTailPrune: true,
    });
    const applied = recipe.apply({ document, source });
    if (!applied) return undefined;
    return { ...applied, byline: "Jay Mody" };
  },
};

/** Derek Sivers (`sive.rs`). */
export const siversAdapter = compileDeclarativeRecipe({
  key: "sivers",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "sive.rs") &&
    document.querySelector("main > article") !== null,
  rootSelectors: ["main > article"],
  metadataSelectors: {
    title: ["main > article header h1", "main > article h1"],
    byline: ["meta[name='author']"],
    publishedAt: ["main > article time"],
  },
  removeSelectors: ["#comments", "footer"],
  skipTailPrune: true,
});

/** Sam Altman Essays (`samaltman.com`, `ia.samaltman.com`). */
export const samAltmanAdapter = withDefaultByline(
  compileDeclarativeRecipe({
    key: "samaltman",
    version: "1",
    match: ({ document, source }) =>
      hostIs(source, "samaltman.com") &&
      document.querySelector("main article, article.post") !== null,
    rootSelectors: ["main article section.prose", "main article", "article.post"],
    metadataSelectors: {
      title: ["main h1", "article.post h2 a", "meta[property='og:title']"],
      publishedAt: ["time"],
    },
    skipTailPrune: true,
  }),
  firstText(
    { querySelectorAll: () => [] } as unknown as ParentNode,
    undefined,
  ) ?? "Sam Altman",
);
