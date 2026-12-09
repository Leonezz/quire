import { compileDeclarativeRecipe, metaValue, squeeze } from "../../recipe-compiler";

const SSG_BODY_SELECTORS = [
  "article.post-single .post-content", // Hugo PaperMod (lilianweng, etc.)
  "article.entry .entry-content", // Hugo Minimo (hillelwayne)
  "article .post-content",
  "article.post-content",
  "article .article-content",
  "article .e-content",
  ".post > .post-content",
  "article.hentry .entry-content",
  "article.hentry > main", // jvns.ca
  "article.post .entry", // Jekyll Now (jalammar, *.github.io)
  "article .entry-content", // Pelican / Octopress / Hexo (eli.thegreenplace.net)
  "div.note.single .notebody", // eugeneyan.com
  "article #markdownBody.markdownBody", // Hakyll (gwern.net)
  "#markdownBody.markdownBody",
  ".page-html .markup-container.page-markup", // Zola / custom (fasterthanli.me)
  "div.content.posts article", // Hugo Coder (mtlynch.io)
  "main > content", // Hugo custom <content> (vickiboykis.com)
  "main > article.single", // nullprogram.com
  "div.site > div.post", // brendangregg.com
  "div#wrap > div#content .col-md-8", // Hakyll Bootstrap (colah.github.io)
] as const;

export const ssgBlogAdapter = compileDeclarativeRecipe({
  key: "ssg-blog",
  version: "1",
  match: ({ document, source }) => {
    const gen = metaValue(document, "meta[name='generator']") ?? "";
    const host = source.hostname.toLowerCase();
    const hasExplicitSsgTemplate = document.querySelector(SSG_BODY_SELECTORS.join(", ")) !== null;
    if (hasExplicitSsgTemplate) return true;
    const isSsgHostOrGen =
      /\b(?:hugo|jekyll|hexo|zola|eleventy|hakyll|pelican)\b/iu.test(gen) ||
      host.endsWith(".github.io") ||
      document.querySelector("div.highlighter-rouge, table.lntable, div.chroma") !== null;
    return isSsgHostOrGen && document.querySelector("main > article") !== null;
  },
  rootSelectors: [...SSG_BODY_SELECTORS, "main > article"],
  excludeRootSelector: "aside, footer, nav, #comments, .comments, .related",
  metadataSelectors: {
    title: [
      "h1.post-title",
      "h1.entry-title",
      "h1.page-title",
      "div.note.single h1.title",
      "article.entry h1.title",
      "div.content.posts h1.title",
    ],
    byline: [
      "meta[name='author']",
      ".post-author",
      ".author-name",
      "span[itemprop='author']",
      "a[rel='author']",
    ],
    publishedAt: [
      "meta[property='article:published_time']",
      "time[datetime]",
      "time.date",
      "time.meta",
      ".post-date",
      ".post-meta time",
      "article.post .date",
    ],
  },
  leadSelectors: {
    heroFigure: ["article .post-cover img", "article > figure.cover-image"],
  },
  removeSelectors: [
    ".post-nav",
    ".paginav",
    ".pagination",
    "#more-posts",
    "#comments",
    "#comments_button",
    ".utterances",
    ".giscus",
    "#disqus_thread",
    ".share-buttons",
    ".share",
    ".sharing",
    ".post-tags",
    ".related-posts",
    "#table-of-contents",
    ".toc",
    "noscript",
  ],
  transform(root, doc) {
    // Pelican / Docutils reStructuredText inline code literals (`<tt class="docutils literal">`).
    for (const tt of Array.from(root.querySelectorAll("tt"))) {
      const code = doc.createElement("code");
      code.textContent = tt.textContent ?? "";
      tt.replaceWith(code);
    }
    const dateDiv = root.querySelector(":scope > .date, .date");
    if (dateDiv) {
      const cleaned = squeeze(dateDiv.textContent).replace(/^written\s+on\s+/iu, "");
      if (/^[A-Z][a-z]+\s+\d{1,2},\s+\d{4}$/u.test(cleaned)) {
        const time = doc.createElement("time");
        time.setAttribute("datetime", cleaned);
        time.textContent = cleaned;
        dateDiv.replaceWith(time);
      }
    }
  },
  skipTailPrune: false,
});
