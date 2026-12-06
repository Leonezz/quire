import { compileDeclarativeRecipe, squeeze } from "../platforms/recipe-compiler";
import type { ArticlePlatformExtractor } from "../platforms/types";
import type { DeclarativeDomTransform, SerializableExtractionRecipe } from "./types";

function validateSelector(document: Document, selector: string): string | undefined {
  const trimmed = selector.trim();
  if (!trimmed) return "Empty CSS selector.";
  try {
    document.querySelectorAll(trimmed);
    return undefined;
  } catch (err) {
    return `Invalid CSS selector "${trimmed}": ${err instanceof Error ? err.message : String(err)}`;
  }
}

export function validateSerializableRecipeSelectors(
  document: Document,
  recipe: SerializableExtractionRecipe,
): string | undefined {
  if (!Array.isArray(recipe.rootSelectors) || recipe.rootSelectors.length === 0) {
    return "Recipe requires at least one rootSelector.";
  }
  const allSelectors: string[] = [...recipe.rootSelectors];
  if (recipe.guardSelector) allSelectors.push(recipe.guardSelector);
  if (recipe.excludeRootSelector) allSelectors.push(recipe.excludeRootSelector);
  if (recipe.removeSelectors) allSelectors.push(...recipe.removeSelectors);
  if (recipe.metadataSelectors?.title) allSelectors.push(...recipe.metadataSelectors.title);
  if (recipe.metadataSelectors?.byline) allSelectors.push(...recipe.metadataSelectors.byline);
  if (recipe.metadataSelectors?.publishedAt) {
    allSelectors.push(...recipe.metadataSelectors.publishedAt);
  }
  if (recipe.leadSelectors?.subtitle) allSelectors.push(...recipe.leadSelectors.subtitle);
  if (recipe.leadSelectors?.heroFigure) allSelectors.push(...recipe.leadSelectors.heroFigure);
  if (recipe.transforms) {
    for (const t of recipe.transforms) {
      if (t.op === "to_footnotes") allSelectors.push(t.inlineSelector);
      else allSelectors.push(t.selector);
      if (t.op === "to_callout" && t.titleSelector) allSelectors.push(t.titleSelector);
    }
  }
  for (const sel of allSelectors) {
    const err = validateSelector(document, sel);
    if (err) return err;
  }
  return undefined;
}

/**
 * A recipe is safe to save as a reusable domain/sender rule only when its root selector has
 * structural specificity (class, id, attribute, or semantic compound path) rather than bare `div` or `body`.
 */
export function isSpecificDomainRecipe(recipe: SerializableExtractionRecipe): boolean {
  if (!recipe.rootSelectors.length) return false;
  return recipe.rootSelectors.every((raw) => {
    const sel = raw.trim();
    if (!sel) return false;
    if (/^(?:\*|html|body|div|section|span|p)$/iu.test(sel)) return false;
    return /[#.[>]|^(?:article|main)\b/iu.test(sel);
  });
}

function applyDeclarativeTransforms(
  root: Element,
  doc: Document,
  transforms: readonly DeclarativeDomTransform[] | undefined,
) {
  if (!transforms?.length) return;
  for (const transform of transforms) {
    if (transform.op === "unwrap") {
      for (const el of Array.from(root.querySelectorAll(transform.selector))) {
        const parent = el.parentNode;
        if (!parent) continue;
        while (el.firstChild) parent.insertBefore(el.firstChild, el);
        el.remove();
      }
    } else if (transform.op === "to_callout") {
      for (const el of Array.from(root.querySelectorAll(transform.selector))) {
        const bq = doc.createElement("blockquote");
        bq.setAttribute("data-callout", transform.kind ?? "note");
        if (transform.titleSelector) {
          const titleEl = el.querySelector(transform.titleSelector);
          const titleText = squeeze(titleEl?.textContent);
          titleEl?.remove();
          if (titleText) {
            const p = doc.createElement("p");
            const strong = doc.createElement("strong");
            strong.textContent = titleText;
            p.appendChild(strong);
            bq.appendChild(p);
          }
        }
        while (el.firstChild) bq.appendChild(el.firstChild);
        el.replaceWith(bq);
      }
    } else if (transform.op === "to_footnotes") {
      const fns = Array.from(root.querySelectorAll(transform.inlineSelector));
      if (fns.length > 0) {
        const section = doc.createElement("section");
        section.setAttribute("class", "footnotes");
        const ol = doc.createElement("ol");
        fns.forEach((fn, idx) => {
          const num = idx + 1;
          const id = `agent-fn-${num}`;
          const li = doc.createElement("li");
          li.setAttribute("id", id);
          li.innerHTML = fn.innerHTML;
          ol.appendChild(li);
          const sup = doc.createElement("sup");
          const a = doc.createElement("a");
          a.setAttribute("href", `#${id}`);
          a.setAttribute("data-footnote-ref", "");
          a.textContent = String(num);
          sup.appendChild(a);
          fn.replaceWith(sup);
        });
        section.appendChild(ol);
        root.appendChild(section);
      }
    } else if (transform.op === "promote_heading") {
      const tag = `h${transform.level}`;
      for (const el of Array.from(root.querySelectorAll(transform.selector))) {
        const h = doc.createElement(tag);
        h.innerHTML = el.innerHTML;
        el.replaceWith(h);
      }
    }
  }
}

export function compileSerializableRecipe(
  recipe: SerializableExtractionRecipe,
  fallbackKey = "learned",
): ArticlePlatformExtractor {
  const key =
    (recipe.key ?? fallbackKey).replace(/[^A-Za-z0-9_.-]+/gu, "-").slice(0, 64) || "learned";
  return compileDeclarativeRecipe({
    key,
    version: "1",
    match({ document }) {
      const err = validateSerializableRecipeSelectors(document, recipe);
      if (err) return false;
      if (recipe.guardSelector && !document.querySelector(recipe.guardSelector)) {
        return false;
      }
      return true;
    },
    rootSelectors: recipe.rootSelectors,
    ...(recipe.excludeRootSelector ? { excludeRootSelector: recipe.excludeRootSelector } : {}),
    ...(recipe.metadataSelectors ? { metadataSelectors: recipe.metadataSelectors } : {}),
    ...(recipe.leadSelectors ? { leadSelectors: recipe.leadSelectors } : {}),
    ...(recipe.removeSelectors ? { removeSelectors: recipe.removeSelectors } : {}),
    skipTailPrune: recipe.skipTailPrune ?? true,
    transform(root, doc) {
      applyDeclarativeTransforms(root, doc, recipe.transforms);
    },
  });
}
