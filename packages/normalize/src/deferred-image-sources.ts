import { parseHTML } from "linkedom";

/**
 * Pages that load images with script, optimizer endpoints, or progressive zoom
 * wrappers leave the <img> without a clean source or wrap it in interactive UI
 * roles (`role="button"`) that downstream sanitizers strip. This pass normalizes
 * image wrappers and resolves deferred / optimizer URLs before AST conversion.
 */
type SrcsetCandidate = { readonly url: string; readonly width?: number; readonly density: number };

const LAZY_SOURCE_ATTRIBUTES = ["data-src", "data-original", "data-lazy-src", "data-url", "data-actualsrc"] as const;
const SRCSET_ATTRIBUTES = ["data-srcset", "srcset"] as const;
export const DISPLAYABLE_SOURCE_TYPE = /^image\/(?:avif|webp|png|jpe?g|gif|svg\+xml)$/u;
const UNDISPLAYABLE_IMAGE = /\.jxl(?:$|[?#])/iu;
const DATA_URL = /^data:/iu;
const ASCII_WHITESPACE = /[\t\n\f\r ]/u;
const WIDTH_DESCRIPTOR = /^([0-9]+)w$/u;
const DENSITY_DESCRIPTOR = /^((?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)x$/u;
const HEIGHT_DESCRIPTOR = /^[0-9]+h$/u;
const OPTIMIZER_PATH = /\/(?:_next\/image|_image)$/u;

/** Reads an attribute whatever its case: linkedom keeps React's "srcSet" as written. */
function attribute(element: Element, name: string) {
  return Array.from(element.attributes).find((value) => value.name.toLowerCase() === name)?.value.trim() || undefined;
}

function displayableUrl(url: string | undefined): url is string {
  if (!url) return false;
  return !DATA_URL.test(url) && !UNDISPLAYABLE_IMAGE.test(url);
}

function unwrapOptimizerUrl(rawUrl: string, baseUri?: string): string {
  if (!baseUri) return rawUrl;
  try {
    const parsed = new URL(rawUrl, baseUri);
    if (OPTIMIZER_PATH.test(parsed.pathname)) {
      const inner = parsed.searchParams.get("url") ?? parsed.searchParams.get("href");
      if (inner && displayableUrl(inner)) {
        return new URL(inner, baseUri).toString();
      }
    }
  } catch {
    // Keep original URL if invalid.
  }
  return rawUrl;
}

/** The descriptors after a candidate URL, up to the comma that ends the candidate (commas inside parentheses do not). */
function descriptorTokens(value: string, start: number) {
  const descriptors: string[] = [];
  let current = "";
  let inParentheses = false;
  let at = start;
  while (at < value.length) {
    const char = value[at] as string;
    at += 1;
    if (inParentheses) {
      current += char;
      if (char === ")") inParentheses = false;
    } else if (char === ",") {
      break;
    } else if (ASCII_WHITESPACE.test(char)) {
      if (current) descriptors.push(current);
      current = "";
    } else {
      if (char === "(") inParentheses = true;
      current += char;
    }
  }
  if (current) descriptors.push(current);
  return { descriptors, end: at };
}

/** One width or density descriptor (a height only alongside a width); anything else invalidates the candidate. */
function candidateFrom(url: string, descriptors: readonly string[]): SrcsetCandidate | undefined {
  const widths = descriptors.flatMap((descriptor) => WIDTH_DESCRIPTOR.exec(descriptor)?.[1] ?? []).map(Number);
  const densities = descriptors.flatMap((descriptor) => DENSITY_DESCRIPTOR.exec(descriptor)?.[1] ?? []).map(Number);
  const heights = descriptors.filter((descriptor) => HEIGHT_DESCRIPTOR.test(descriptor));
  if (widths.length + densities.length + heights.length !== descriptors.length) return undefined;
  if (widths.length + densities.length > 1 || heights.length > 1 || (heights.length && !widths.length)) return undefined;
  if (widths[0] === 0) return undefined;
  return widths.length ? { density: 1, url, width: widths[0] } : { density: densities[0] ?? 1, url };
}

/** Parses a srcset value by the HTML rules: a URL is a run of non-whitespace, and a comma right after it ends the candidate. */
function srcsetCandidates(value: string): SrcsetCandidate[] {
  const candidates: SrcsetCandidate[] = [];
  let at = 0;
  while (at < value.length) {
    while (at < value.length && (ASCII_WHITESPACE.test(value[at] as string) || value[at] === ",")) at += 1;
    if (at >= value.length) break;
    let end = at;
    while (end < value.length && !ASCII_WHITESPACE.test(value[end] as string)) end += 1;
    const token = value.slice(at, end);
    const url = token.replace(/,+$/u, "");
    const parsed = url === token ? descriptorTokens(value, end) : { descriptors: [], end };
    at = parsed.end;
    const candidate = candidateFrom(url, parsed.descriptors);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

/** The biggest displayable candidate: by width when the srcset gives widths, else by pixel density. */
export function largestSrcsetCandidate(value: string | undefined): SrcsetCandidate | undefined {
  const candidates = srcsetCandidates(value ?? "").filter((candidate) => displayableUrl(candidate.url));
  const sized = candidates.filter((candidate) => candidate.width !== undefined);
  const pool = sized.length ? sized : candidates;
  const size = (candidate: SrcsetCandidate) => candidate.width ?? candidate.density;
  return pool.reduce<SrcsetCandidate | undefined>((best, candidate) => (!best || size(candidate) > size(best) ? candidate : best), undefined);
}

function matchingSrcsetDensity(element: Element, targetUrl: string): number | undefined {
  const targetStem = targetUrl.split(/[?#]/u, 1)[0];
  for (const name of SRCSET_ATTRIBUTES) {
    const raw = attribute(element, name);
    if (!raw) continue;
    const candidates = srcsetCandidates(raw).filter((c) => displayableUrl(c.url));
    const exact = candidates.find(
      (c) => c.url === targetUrl || (targetStem && c.url.split(/[?#]/u, 1)[0] === targetStem),
    );
    if (exact && exact.density > 1 && exact.density <= 8) return exact.density;
  }
  return undefined;
}

function substackDataAttrsSource(image: Element): string | undefined {
  const raw = attribute(image, "data-attrs");
  if (!raw || !raw.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(raw) as { src?: unknown };
    if (typeof parsed.src === "string" && /^https?:\/\//iu.test(parsed.src)) {
      return parsed.src.trim();
    }
  } catch {
    // Ignore malformed JSON attribute.
  }
  return undefined;
}

function lazySource(image: Element) {
  return LAZY_SOURCE_ATTRIBUTES.map((name) => attribute(image, name)).find(displayableUrl) ?? substackDataAttrsSource(image);
}

function srcsetCandidate(element: Element): SrcsetCandidate | undefined {
  for (const name of SRCSET_ATTRIBUTES) {
    const found = largestSrcsetCandidate(attribute(element, name));
    if (found) return found;
  }
  return undefined;
}

/** The <picture> source a browser without JPEG XL would pick at the default viewport: the first displayable one without a media query. */
function pictureCandidate(image: Element): SrcsetCandidate | undefined {
  const picture = image.parentElement;
  if (picture?.tagName.toLowerCase() !== "picture") return undefined;
  const siblings = Array.from(picture.children);
  const usable = siblings.slice(0, siblings.indexOf(image)).flatMap((source) => {
    if (source.tagName.toLowerCase() !== "source") return [];
    const type = attribute(source, "type")?.split(";")[0]?.trim().toLowerCase();
    if (type !== undefined && !DISPLAYABLE_SOURCE_TYPE.test(type)) return [];
    const candidate = srcsetCandidate(source);
    return candidate ? [{ candidate, media: attribute(source, "media") }] : [];
  });
  return (usable.find((source) => source.media === undefined) ?? usable[0])?.candidate;
}

/** The node after this one, past whitespace and comments. */
function nextContentSibling(node: Node) {
  let next = node.nextSibling;
  while (next && (next.nodeType === 8 || (next.nodeType === 3 && !next.textContent?.trim()))) next = next.nextSibling;
  return next;
}

/**
 * Lazy loaders follow the placeholder with a <noscript> copy of the image. The
 * reader shows that copy, so giving the placeholder a source would show the
 * image twice.
 */
function hasNoscriptFallback(image: Element) {
  const next = nextContentSibling(image);
  return next?.nodeName.toLowerCase() === "noscript" && (next as Element).querySelector("img") !== null;
}

function deferredImageCandidate(image: Element): { url: string; density?: number } | undefined {
  if (displayableUrl(attribute(image, "src")) || hasNoscriptFallback(image)) return undefined;
  const lazy = lazySource(image);
  if (lazy) return { url: lazy };
  const chosen = srcsetCandidate(image) ?? pictureCandidate(image);
  if (!chosen) return undefined;
  return {
    url: chosen.url,
    ...(chosen.density > 1 && chosen.density <= 8 ? { density: chosen.density } : {}),
  };
}

function setSrcAttribute(image: Element, value: string) {
  for (const name of Array.from(image.attributes, (attr) => attr.name)) {
    if (name.toLowerCase() === "src") image.removeAttribute(name);
  }
  image.setAttribute("src", value);
}

/**
 * Normalizes zoom wrappers (Medium `<div role="button">` around `<picture>`),
 * strips explicit blur-placeholder `<img>` siblings (Cloudflare `data-image-placeholder`),
 * resolves lazy/srcset/`<picture>`/`data-attrs` sources, and unwraps `/_next/image`
 * & `/_image` optimizer URLs when `baseUri` is supplied.
 */
export function resolveDeferredImageSources(html: string, baseUri?: string) {
  if (!/<(?:img|picture)\b/iu.test(html)) return { html, replacements: 0 };
  const document = parseHTML(`<html><body>${html}</body></html>`).document;
  let replacements = 0;
  let domRewritten = false;

  // Medium wraps zoomable figures in <div role="button"> with a ".speechify-ignore" prompt.
  for (const prompt of Array.from(document.body.querySelectorAll(".speechify-ignore"))) {
    if (/view image in full size/iu.test(prompt.textContent ?? "")) {
      prompt.remove();
      domRewritten = true;
    }
  }
  for (const wrapper of Array.from(document.body.querySelectorAll("[role='button']"))) {
    const tag = wrapper.tagName.toLowerCase();
    if (tag === "button") continue;
    if (wrapper.querySelector("img, picture") && !wrapper.querySelector("input, select, textarea")) {
      wrapper.removeAttribute("role");
      wrapper.removeAttribute("tabindex");
      domRewritten = true;
    }
  }

  // Drop explicit blur/SVG placeholder images when a real sibling image exists in the same frame/figure.
  for (const placeholder of Array.from(
    document.body.querySelectorAll(
      "img[data-image-placeholder], img.pt-image-placeholder, img.pt-portable-image-placeholder, img[aria-hidden='true'][src^='data:']",
    ),
  )) {
    const container = placeholder.closest("figure, picture, div") ?? placeholder.parentElement;
    if (!container) continue;
    const otherImages = Array.from(container.querySelectorAll("img")).filter((img) => img !== placeholder);
    if (otherImages.length > 0) {
      placeholder.remove();
      domRewritten = true;
    }
  }

  for (const image of Array.from(document.body.querySelectorAll("img"))) {
    const deferred = deferredImageCandidate(image);
    if (deferred) {
      setSrcAttribute(image, unwrapOptimizerUrl(deferred.url, baseUri));
      if (deferred.density && !attribute(image, "data-dpr")) {
        image.setAttribute("data-dpr", String(deferred.density));
      }
      replacements += 1;
      continue;
    }
    const currentSrc = attribute(image, "src");
    if (currentSrc && displayableUrl(currentSrc)) {
      if (!attribute(image, "data-dpr")) {
        const density = matchingSrcsetDensity(image, currentSrc);
        if (density !== undefined) {
          image.setAttribute("data-dpr", String(density));
          domRewritten = true;
        }
      }
      const unwrapped = unwrapOptimizerUrl(currentSrc, baseUri);
      if (unwrapped !== currentSrc) {
        setSrcAttribute(image, unwrapped);
        replacements += 1;
      }
    }
  }

  return {
    html: replacements > 0 || domRewritten ? document.body.innerHTML : html,
    replacements,
  };
}
