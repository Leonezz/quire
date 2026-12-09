import { parseHTML } from "linkedom";

import { preextractArticleDocument } from "../article-preextract";
import { unwrapLayoutTables } from "../layout-tables";
import type { ArticlePlatformExtractor, DeclarativePlatformRecipe } from "./types";

export function squeeze(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/gu, " ").trim();
}

export function metaValue(document: Document, selector: string): string | undefined {
  const val = squeeze(document.querySelector(selector)?.getAttribute("content"));
  return val || undefined;
}

export function firstText(
  root: ParentNode,
  selectors: readonly string[] | undefined,
  maxLen = 300,
): string | undefined {
  if (!selectors) return undefined;
  for (const selector of selectors) {
    for (const el of Array.from(root.querySelectorAll(selector))) {
      const raw =
        el.tagName.toUpperCase() === "META"
          ? el.getAttribute("content")
          : el.textContent;
      const text = squeeze(raw);
      if (text) return text.slice(0, maxLen);
    }
  }
  return undefined;
}

export function firstDatetime(
  root: ParentNode,
  selectors: readonly string[] | undefined,
): string | undefined {
  if (!selectors) return undefined;
  for (const selector of selectors) {
    for (const el of Array.from(root.querySelectorAll(selector))) {
      const attr = squeeze(el.getAttribute("datetime") ?? el.getAttribute("content"));
      if (attr) return attr;
      const text = squeeze(el.textContent).replace(
        /^(?:written|published|posted|updated)\s+(?:on\s+)?/iu,
        "",
      );
      if (text) return text;
    }
  }
  return undefined;
}

function hasHeroAlready(root: Element, heroImg: Element): boolean {
  const heroSrc = heroImg.getAttribute("src") ?? heroImg.getAttribute("data-src") ?? "";
  if (!heroSrc) return false;
  const heroFile = heroSrc.split(/[?#]/u, 1)[0]?.split("/").pop() ?? "";
  if (heroFile.length < 4) return false;
  return Array.from(root.querySelectorAll("img")).some((img) => {
    const src =
      img.getAttribute("src") ?? img.getAttribute("data-src") ?? img.getAttribute("srcset") ?? "";
    return src.includes(heroFile);
  });
}

function attachAdjacentFootnotes(root: Element, scope: ParentNode) {
  if (root.querySelector(".footnotes, [role='doc-endnotes'], section.footnotes")) return;
  for (const fn of Array.from(
    scope.querySelectorAll(".footnotes, [role='doc-endnotes'], section.footnotes"),
  )) {
    if (!root.contains(fn)) {
      root.appendChild(fn.cloneNode(true));
    }
  }
}

export function compileDeclarativeRecipe(
  recipe: DeclarativePlatformRecipe,
): ArticlePlatformExtractor {
  return {
    key: recipe.key,
    version: recipe.version,
    apply(context) {
      if (!recipe.match(context)) return undefined;

      const clone = context.document.cloneNode(true) as Document;
      const minChars = recipe.minTextLength ?? 80;
      let matchedRoot: Element | undefined;

      for (const selector of recipe.rootSelectors) {
        for (const candidate of Array.from(clone.querySelectorAll(selector))) {
          if (recipe.excludeRootSelector && candidate.closest(recipe.excludeRootSelector)) {
            continue;
          }
          if (squeeze(candidate.textContent).length >= minChars) {
            matchedRoot = candidate;
            break;
          }
        }
        if (matchedRoot) break;
      }
      if (!matchedRoot) return undefined;

      const title = firstText(clone, recipe.metadataSelectors?.title, 500);
      const byline = firstText(clone, recipe.metadataSelectors?.byline, 200);
      const publishedAt = firstDatetime(clone, recipe.metadataSelectors?.publishedAt);

      const articleContainer = matchedRoot.closest("article, main, [role='main']") ?? clone.body;
      if (articleContainer && articleContainer !== matchedRoot) {
        attachAdjacentFootnotes(matchedRoot, articleContainer);
      }

      if (recipe.leadSelectors?.heroFigure) {
        for (const sel of recipe.leadSelectors.heroFigure) {
          const hero = clone.querySelector(sel);
          if (!hero || matchedRoot.contains(hero)) continue;
          const img = hero.tagName.toLowerCase() === "img" ? hero : hero.querySelector("img");
          if (img && !hasHeroAlready(matchedRoot, img)) {
            const fig =
              hero.tagName.toLowerCase() === "figure"
                ? (hero.cloneNode(true) as Element)
                : (() => {
                    const f = clone.createElement("figure");
                    f.appendChild(img.cloneNode(true));
                    return f;
                  })();
            matchedRoot.prepend(fig);
          }
          break;
        }
      }

      if (recipe.leadSelectors?.subtitle) {
        const dek = firstText(clone, recipe.leadSelectors.subtitle, 500);
        if (dek && (!title || dek.toLowerCase() !== title.toLowerCase())) {
          const bodySample = squeeze(matchedRoot.textContent).slice(0, 600);
          if (!bodySample.includes(dek)) {
            const p = clone.createElement("p");
            const em = clone.createElement("em");
            em.textContent = dek;
            p.appendChild(em);
            matchedRoot.prepend(p);
          }
        }
      }

      if (recipe.removeSelectors?.length) {
        const combined = recipe.removeSelectors.join(", ");
        for (const el of Array.from(matchedRoot.querySelectorAll(combined))) {
          el.remove();
        }
      }

      recipe.transform?.(matchedRoot, clone, context);

      const sandboxDoc = parseHTML(`<!doctype html><html><body></body></html>`).document;
      const wrapper = sandboxDoc.createElement("article");
      wrapper.setAttribute("data-platform-adapter", recipe.key);
      wrapper.innerHTML =
        matchedRoot.tagName.toUpperCase() === "TABLE"
          ? matchedRoot.outerHTML
          : matchedRoot.innerHTML;
      sandboxDoc.body.appendChild(wrapper);
      const preextractionRules = preextractArticleDocument(sandboxDoc, context.source.toString());
      if (unwrapLayoutTables(sandboxDoc, wrapper, "web-safe") > 0) {
        preextractionRules.push("article.preextract.layout-tables@1");
      }

      const content = wrapper.outerHTML.trim();
      if (!content || squeeze(wrapper.textContent).length < minChars) return undefined;

      return {
        key: recipe.key,
        version: recipe.version,
        content,
        ...(title ? { title } : {}),
        ...(byline ? { byline } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        ...(recipe.skipTailPrune ? { skipTailPrune: true } : {}),
        ...(preextractionRules.length ? { preextractionRules } : {}),
      };
    },
  };
}
