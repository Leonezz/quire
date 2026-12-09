import { compileDeclarativeRecipe, squeeze } from "../../recipe-compiler";
import type { ArticlePlatformExtractor } from "../../types";

const CLOUDFLARE_BLOG_HOSTS = new Set(["blog.cloudflare.com"]);

export const cloudflareBlogAdapter: ArticlePlatformExtractor = {
  key: "cloudflare-blog",
  version: "1",
  apply({ document, source }) {
    if (
      !CLOUDFLARE_BLOG_HOSTS.has(source.hostname.toLowerCase()) ||
      !document.querySelector(
        "article .article-content, .post-content .article-content, article .post-content",
      )
    ) {
      return undefined;
    }
    const authors = Array.from(
      new Set(
        Array.from(
          document.querySelectorAll("article a[href*='/author/'], header a[href*='/author/']"),
        )
          .map((a) => squeeze(a.textContent))
          .filter(Boolean),
      ),
    );
    const byline = authors.length > 0 ? authors.slice(0, 6).join(", ") : undefined;

    const recipe = compileDeclarativeRecipe({
      key: "cloudflare-blog",
      version: "1",
      match: () => true,
      rootSelectors: [
        "article .article-content",
        ".post-content .article-content",
        "article .post-content",
      ],
      metadataSelectors: {
        title: ["article h1", "h1"],
      },
      leadSelectors: {
        heroFigure: [
          ".post-content > div img.pt-image-placeholder-media",
          ".post-content > div > img",
          ".post-content > figure",
          "article > figure",
        ],
      },
      removeSelectors: [
        "header",
        "template",
        ".image-lightbox",
        "button",
        "img[data-image-placeholder]",
        ".pt-image-placeholder",
        ".pt-portable-image-placeholder",
        "[id*='ai-search']",
        ".related-posts",
      ],
      skipTailPrune: true,
    });

    const applied = recipe.apply({ document, source });
    if (!applied) return undefined;
    return {
      ...applied,
      ...(byline ? { byline } : {}),
    };
  },
};
