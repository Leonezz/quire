const MAX_PIXEL_BOUND = 20_000;
const MAX_STYLESHEET_SCAN_CHARS = 256 * 1024;
const MAX_EXTRACTED_STYLE_RULES = 200;
const MAX_SIZING_CONTAINER_TEXT_CHARS = 120;

const ALWAYS_SIZING_WRAPPER_TAGS = new Set(["figure", "picture", "a", "span"]);
const CONDITIONAL_SIZING_CONTAINER_TAGS = new Set([
  "td",
  "th",
  "div",
  "p",
  "table",
  "center",
]);
const PROSE_STRUCTURAL_SELECTOR = "h1, h2, h3, h4, h5, h6, pre, blockquote, ul, ol";

const TAILWIND_NAMED_MAX_WIDTH_PX: Readonly<Record<string, number>> = {
  "2xs": 256,
  xs: 320,
  sm: 384,
  md: 448,
  lg: 512,
  xl: 576,
  "2xl": 672,
};

function clampPixelBound(rawPx: number): number | undefined {
  if (!Number.isFinite(rawPx)) return undefined;
  const rounded = Math.round(rawPx);
  return rounded >= 1 && rounded <= MAX_PIXEL_BOUND ? rounded : undefined;
}

export function minDefinedCap(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/**
 * Parses an HTML `width` / `height` / `data-max-display-width` attribute value (`"140"` or `"140px"`).
 * Rejects percentages (`"100%"`) and keywords (`"auto"`).
 */
export function parseHtmlPixelAttr(
  raw: string | null | undefined,
): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+(?:\.\d+)?(?:px)?$/iu.test(trimmed)) return undefined;
  return clampPixelBound(Number.parseFloat(trimmed));
}

/**
 * Parses a deterministic CSS length value (`px`, `rem`, `em`, `pt`, `ex`, `ch`) into logical CSS pixels.
 * Rejects viewport/percentage/keyword lengths (`100%`, `50vw`, `auto`, `none`).
 */
export function parseCssPixelLength(
  raw: string | null | undefined,
): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/!important/giu, "").trim();
  const match = /^(\d+(?:\.\d+)?)(px|rem|em|pt|ex|ch)$/iu.exec(cleaned);
  if (!match) return undefined;
  const amount = Number.parseFloat(match[1]!);
  const unit = match[2]!.toLowerCase();
  switch (unit) {
    case "px":
      return clampPixelBound(amount);
    case "rem":
    case "em":
      return clampPixelBound(amount * 16);
    case "pt":
      return clampPixelBound(amount * (96 / 72));
    case "ex":
    case "ch":
      return clampPixelBound(amount * 8);
    default:
      return undefined;
  }
}

/**
 * Extracts the tightest finite `width` / `max-width` pixel cap from an inline `style` attribute
 * or CSS declaration block.
 */
export function parseStyleMaxPixelWidth(
  style: string | null | undefined,
): number | undefined {
  if (!style) return undefined;
  let cap: number | undefined;
  for (const decl of style.split(";")) {
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    if (prop !== "width" && prop !== "max-width") continue;
    const px = parseCssPixelLength(decl.slice(colon + 1));
    if (px !== undefined) {
      cap = minDefinedCap(cap, px);
    }
  }
  return cap;
}

/**
 * Parses deterministic Tailwind / atomic CSS width & max-width utility tokens
 * (e.g. `w-12`, `size-8`, `w-32 md:w-40`, `w-[140px]`, `max-w-[12rem]`, `max-w-xs`).
 * For responsive breakpoint variants of the same property (`w-24 md:w-36`), uses the largest
 * desktop breakpoint before intersecting `width` and `max-width`.
 */
export function parseUtilityClassMaxPixelWidth(
  classAttr: string | null | undefined,
): number | undefined {
  if (!classAttr) return undefined;
  let maxWidthUtility: number | undefined;
  let maxMaxWidthUtility: number | undefined;

  for (const rawToken of classAttr.split(/\s+/u)) {
    if (!rawToken) continue;
    const parts = rawToken.split(":");
    let core = rawToken;
    if (parts.length === 2) {
      const prefix = parts[0]!.toLowerCase();
      if (!/^(?:sm|md|lg|xl|2xl)$/u.test(prefix)) continue;
      core = parts[1]!;
    } else if (parts.length > 2) {
      continue;
    }

    const cleanCore = core.startsWith("!") ? core.slice(1) : core;

    const widthScale = /^(?:w|size)-(\d+(?:\.5)?)$/u.exec(cleanCore);
    if (widthScale) {
      const units = Number.parseFloat(widthScale[1]!);
      if (units >= 1 && units <= 240) {
        const px = clampPixelBound(units * 4);
        if (px !== undefined) {
          maxWidthUtility =
            maxWidthUtility !== undefined ? Math.max(maxWidthUtility, px) : px;
        }
      }
      continue;
    }

    const widthArbitrary = /^(?:w|size)-\[([^\]]+)\]$/u.exec(cleanCore);
    if (widthArbitrary) {
      const px = parseCssPixelLength(widthArbitrary[1]);
      if (px !== undefined) {
        maxWidthUtility =
          maxWidthUtility !== undefined ? Math.max(maxWidthUtility, px) : px;
      }
      continue;
    }

    const maxWScale = /^max-w-(\d+(?:\.5)?)$/u.exec(cleanCore);
    if (maxWScale) {
      const units = Number.parseFloat(maxWScale[1]!);
      if (units >= 1 && units <= 240) {
        const px = clampPixelBound(units * 4);
        if (px !== undefined) {
          maxMaxWidthUtility =
            maxMaxWidthUtility !== undefined ? Math.max(maxMaxWidthUtility, px) : px;
        }
      }
      continue;
    }

    const maxWNamed = /^max-w-(2xs|xs|sm|md|lg|xl|2xl)$/u.exec(cleanCore);
    if (maxWNamed) {
      const px = TAILWIND_NAMED_MAX_WIDTH_PX[maxWNamed[1]!];
      if (px !== undefined) {
        maxMaxWidthUtility =
          maxMaxWidthUtility !== undefined ? Math.max(maxMaxWidthUtility, px) : px;
      }
      continue;
    }

    const maxWArbitrary = /^max-w-\[([^\]]+)\]$/u.exec(cleanCore);
    if (maxWArbitrary) {
      const px = parseCssPixelLength(maxWArbitrary[1]);
      if (px !== undefined) {
        maxMaxWidthUtility =
          maxMaxWidthUtility !== undefined ? Math.max(maxMaxWidthUtility, px) : px;
      }
    }
  }

  return minDefinedCap(maxWidthUtility, maxMaxWidthUtility);
}

/**
 * True when an element's authored width cap applies directly to a single enclosed `<img>`
 * rather than acting as a multi-paragraph article/page column wrapper.
 */
export function isSingleImageSizingContainer(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === "img") return true;
  if (ALWAYS_SIZING_WRAPPER_TAGS.has(tag)) {
    return el.querySelectorAll("img").length === 1;
  }
  if (!CONDITIONAL_SIZING_CONTAINER_TAGS.has(tag)) return false;
  if (el.querySelectorAll("img").length !== 1) return false;
  if (el.querySelector(PROSE_STRUCTURAL_SELECTOR) !== null) return false;
  const textLen = (el.textContent ?? "").replace(/\s+/gu, " ").trim().length;
  return textLen <= MAX_SIZING_CONTAINER_TEXT_CHARS;
}

/**
 * Computes the tightest authored pixel width cap declared directly on `el`
 * (`data-max-display-width`, `style="width/max-width"`, utility width classes,
 * or non-percentage HTML `width` on `<td>`/`<th>`/`<table>`).
 */
export function elementOwnMaxDisplayWidth(el: Element): number | undefined {
  const tag = el.tagName.toLowerCase();
  let cap = parseHtmlPixelAttr(el.getAttribute("data-max-display-width"));
  cap = minDefinedCap(cap, parseStyleMaxPixelWidth(el.getAttribute("style")));
  cap = minDefinedCap(cap, parseUtilityClassMaxPixelWidth(el.getAttribute("class")));
  if (tag === "td" || tag === "th" || tag === "table") {
    cap = minDefinedCap(cap, parseHtmlPixelAttr(el.getAttribute("width")));
  }
  return cap;
}

export function mergeMaxDisplayWidthAttr(el: Element, cap: number): void {
  const existing = parseHtmlPixelAttr(el.getAttribute("data-max-display-width"));
  const merged = minDefinedCap(existing, cap);
  if (merged !== undefined) {
    el.setAttribute("data-max-display-width", String(merged));
  }
}

/**
 * Walks from `img` up to `stopAt` (inclusive) and returns the tightest authored display-width
 * cap from `img` and any single-image sizing ancestor along the chain.
 */
export function resolveAncestorMaxDisplayWidth(
  img: Element,
  stopAt?: Element | null,
): number | undefined {
  let cap = elementOwnMaxDisplayWidth(img);
  let cursor: Element | null = img.parentElement;
  while (cursor) {
    if (isSingleImageSizingContainer(cursor)) {
      cap = minDefinedCap(cap, elementOwnMaxDisplayWidth(cursor));
    }
    if (stopAt && cursor === stopAt) break;
    cursor = cursor.parentElement;
  }
  return cap;
}

function findMatchingBrace(css: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export interface ExtractedCssWidthRule {
  readonly selector: string;
  readonly maxWidth: number;
}

/**
 * Extracts finite `width` / `max-width` rules from embedded `<style>` stylesheet text,
 * unwrapping desktop `@media screen` / `@media (min-width: ...)` blocks while skipping
 * mobile-only `@media (max-width: ...)` and `@media print` overrides.
 */
export function extractCssWidthRules(cssText: string): ExtractedCssWidthRule[] {
  if (!cssText) return [];
  const bounded = cssText.slice(0, MAX_STYLESHEET_SCAN_CHARS);
  const uncommented = bounded.replace(/\/\*[\s\S]*?\*\//gu, "");
  const rules: ExtractedCssWidthRule[] = [];

  const scanBlock = (chunk: string) => {
    let cursor = 0;
    while (cursor < chunk.length && rules.length < MAX_EXTRACTED_STYLE_RULES) {
      const openIdx = chunk.indexOf("{", cursor);
      if (openIdx < 0) break;
      const closeIdx = findMatchingBrace(chunk, openIdx);
      if (closeIdx < 0) break;

      const prelude = chunk.slice(cursor, openIdx).replace(/\s+/gu, " ").trim();
      const body = chunk.slice(openIdx + 1, closeIdx);
      cursor = closeIdx + 1;

      if (!prelude) continue;
      if (prelude.startsWith("@")) {
        const lower = prelude.toLowerCase();
        if (lower.startsWith("@media")) {
          // Skip mobile-narrowing or print-only media blocks so desktop layout isn't clamped to phone widths.
          if (/\bmax-width\s*:/u.test(lower) || /\bprint\b/u.test(lower)) {
            continue;
          }
          scanBlock(body);
        } else if (lower.startsWith("@supports") || lower.startsWith("@layer")) {
          scanBlock(body);
        }
        continue;
      }

      const cap = parseStyleMaxPixelWidth(body);
      if (cap === undefined) continue;

      for (const rawSel of prelude.split(",")) {
        if (rules.length >= MAX_EXTRACTED_STYLE_RULES) break;
        const selector = rawSel.trim();
        if (
          !selector ||
          selector === "*" ||
          /^(?:html|body)$/iu.test(selector) ||
          /:(?:hover|focus|active|visited|before|after|first-line|first-letter|backdrop|placeholder)\b/iu.test(
            selector,
          )
        ) {
          continue;
        }
        rules.push({ selector, maxWidth: cap });
      }
    }
  };

  scanBlock(uncommented);
  return rules;
}

/**
 * Collects raw `<style>...</style>` blocks from an HTML string before `<head>`/`<style>` stripping.
 */
export function collectRawStyleBlocks(rawHtml: string): string[] {
  const blocks: string[] = [];
  const re = /<style\b[^>]*>([\s\S]*?)<\/style>/giu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rawHtml)) !== null) {
    const content = match[1]?.trim();
    if (content) blocks.push(content);
  }
  return blocks;
}

/**
 * Applies finite pixel width caps from `<style>` blocks onto matching `<img>` and
 * single-image sizing containers in `root` before `<style>` tags are discarded.
 */
export function bakeStylesheetImageWidthCaps(
  root: ParentNode,
  cssBlocks: readonly string[],
): number {
  if (cssBlocks.length === 0) return 0;
  const rules = cssBlocks.flatMap((block) => extractCssWidthRules(block));
  if (rules.length === 0) return 0;

  let applied = 0;
  for (const rule of rules) {
    let matched: Element[];
    try {
      matched = Array.from(root.querySelectorAll(rule.selector));
    } catch {
      continue;
    }
    for (const el of matched) {
      if (isSingleImageSizingContainer(el)) {
        mergeMaxDisplayWidthAttr(el, rule.maxWidth);
        const innerImg =
          el.tagName.toLowerCase() === "img" ? null : el.querySelector("img");
        if (innerImg) {
          mergeMaxDisplayWidthAttr(innerImg, rule.maxWidth);
        }
        applied += 1;
      }
    }
  }
  return applied;
}

/**
 * Detects unambiguous Retina pixel density markers (> 1x) from an image URL:
 * - `@2x`, `@3x`, `@4x` (or `_2x`, `_3x` immediately preceding an image extension)
 * - `?dpr=2` / `&dpr=3` query parameters
 * - CDN path transform tokens such as Cloudinary/Imgix `dpr_2` or `dpr_2.0`
 */
export function inferImageDprFromUrl(
  url: string | null | undefined,
): number | undefined {
  if (!url || url.startsWith("data:")) return undefined;
  const queryMatch = /[?&]dpr=([234](?:\.\d+)?)(?:&|#|$)/iu.exec(url);
  if (queryMatch) {
    const dpr = Number.parseFloat(queryMatch[1]!);
    if (dpr > 1 && dpr <= 4) return dpr;
  }
  const pathPart = url.split(/[?#]/u, 1)[0] ?? "";
  const cdnMatch = /(?:^|\/|,)dpr_([234](?:\.\d+)?)(?:,|\/|$)/iu.exec(pathPart);
  if (cdnMatch) {
    const dpr = Number.parseFloat(cdnMatch[1]!);
    if (dpr > 1 && dpr <= 4) return dpr;
  }
  const suffixMatch =
    /(?:@([234])x(?:\.[a-z0-9]{2,5})?|_([234])x\.[a-z0-9]{2,5})$/iu.exec(
      pathPart,
    );
  if (suffixMatch) {
    const dpr = Number.parseInt(suffixMatch[1] ?? suffixMatch[2] ?? "", 10);
    if (dpr >= 2 && dpr <= 4) return dpr;
  }
  return undefined;
}
