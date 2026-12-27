import type {
  Element,
  Nodes,
  Root,
  Text,
} from "hast";
import rehypeParse from "rehype-parse";
import rehypeSanitize, {
  defaultSchema,
  type Options as SanitizeOptions,
} from "rehype-sanitize";
import { unified } from "unified";

import {
  isInlineImageUrl, isWebUrl, walkContent, type Block, type ContentNode, type Dest, type Image, type Inline,
  type ResourceVariant, type SourceLoc,
} from "@read/content";
import { ContentDraft, type SourceInput } from "./content-draft";
import { DISPLAYABLE_SOURCE_TYPE, largestSrcsetCandidate } from "./deferred-image-sources";
import {
  inferImageDprFromUrl,
  minDefinedCap,
  parseHtmlPixelAttr,
  parseStyleMaxPixelWidth,
  parseUtilityClassMaxPixelWidth,
} from "./image-geometry";
import { trackingPixelRule } from "./image-policy";
import { htmlStructureWithinBudget, utf8ByteLength, Utf8Budget } from "./output-budget";

// <video> and <audio> are here so their fallback text ("Your browser does not support…") never reads as
// body text; the ones with a URL were already turned into links (embedded-media.ts).
const ACTIVE_TAGS = new Set([
  "audio",
  "button",
  "embed",
  "form",
  "iframe",
  "input",
  "object",
  "script",
  "style",
  "svg",
  "video",
]);
export const INLINE_CONTAINER_TAGS = new Set(["font", "span", "b", "i", "em", "strong", "small", "big", "center"]);
const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "fieldset",
  "footer",
  "header",
  "main",
  "nav",
  "section",
  "summary",
]);
export const FLOW_ELEMENT_TAGS = new Set([
  ...BLOCK_TAGS,
  "blockquote",
  "figure",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "ol",
  "p",
  "pre",
  "table",
  "ul",
]);
const SANITIZER_TAG_NAMES = new Set([
  ...(defaultSchema.tagNames ?? []),
  "abbr", "bdi", "bdo", "ruby", "rt", "rp", "time", "picture", "source", "s",
  "annotation",
  "article",
  "aside",
  "caption",
  "cite",
  "dd",
  "details",
  "dfn",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "header",
  "ins",
  "kbd",
  "main",
  "mark",
  "math",
  "merror",
  "mfrac",
  "mi",
  "mn",
  "mo",
  "mover",
  "mpadded",
  "mphantom",
  "mroot",
  "mrow",
  "mmultiscripts",
  "ms",
  "mspace",
  "msqrt",
  "mstyle",
  "msub",
  "msubsup",
  "msup",
  "mprescripts",
  "none",
  "mtable",
  "mtd",
  "mtext",
  "mtr",
  "munder",
  "munderover",
  "nav",
  "q",
  "section",
  "semantics",
  "summary",
  "tbody",
  "tfoot",
  "thead",
  "var",
]);

function appendAttributes(tagName: string, names: string[]) {
  return [...(defaultSchema.attributes?.[tagName] ?? []), ...names];
}

// These MathML attributes carry meaning (e.g. a bold vector versus a scalar,
// or a zero-width fraction bar). Keep the list scoped to presentation elements.
const mathStyle = ["displaystyle", "mathvariant", "scriptlevel"];
const mathAlignment = [...mathStyle, "columnalign", "rowalign"];

const sanitizerSchema: SanitizeOptions = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    "*": appendAttributes("*", ["className", "dir", "id", "lang", "role", "ariaLabel", "dataFlow",
      "its-locale-filter-list", "its-locale-filter-type"]),
    a: appendAttributes("a", [
      "download",
      "dataFootnoteBackref",
      "dataFootnoteRef",
      "id",
      "role",
    ]),
    time: ["dateTime"],
    li: appendAttributes("li", ["value", "dataChecked"]),
    article: appendAttributes("article", ["dataSourceFormat"]),
    aside: appendAttributes("aside", ["dataGroup"]),
    abbr: appendAttributes("abbr", ["title"]),
    annotation: ["encoding"],
    blockquote: appendAttributes("blockquote", ["dataCallout"]),
    code: appendAttributes("code", ["className"]),
    div: appendAttributes("div", ["className", "dataGroup", "dataAlgorithmLine", "dataIndent", "dataLine", "dataEquationNumber", "role"]),
    dl: appendAttributes("dl", ["dataVariant"]),
    figure: appendAttributes("figure", ["dataReaderAlgorithm"]),
    img: appendAttributes("img", [
      "alt",
      "dataDpr", "dataIconRole",
      "dataMaxDisplayWidth",
      "height",
      "src",
      "title",
      "width",
    ]),
    math: [...mathStyle, "display", "alttext", "id", "title"],
    mi: mathStyle, mn: mathStyle, mo: mathStyle, ms: mathStyle, mtext: mathStyle,
    mrow: mathStyle, mstyle: mathStyle,
    mfrac: [...mathStyle, "linethickness"],
    mtable: mathAlignment, mtr: mathAlignment, mtd: [...mathAlignment, "columnspan", "rowSpan"],
    // The default list policy keeps only the GFM task-list class.
    ol: ["className", "reversed", ...(defaultSchema.attributes?.ol ?? [])],
    pre: appendAttributes("pre", ["className", "dataLang", "dataLanguage", "dataMeta"]),
    ul: ["className", ...(defaultSchema.attributes?.ul ?? [])],
    section: appendAttributes("section", ["className", "role"]),
    source: ["media", "srcSet", "dataSrcset", "type"],
    span: appendAttributes("span", ["className", "role"]),
    td: appendAttributes("td", ["align", "colSpan", "rowSpan", "headers"]),
    th: appendAttributes("th", ["align", "colSpan", "rowSpan", "headers", "scope"]),
  },
  clobberPrefix: "reader-",
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https", "mailto"],
    // data: only survives as an image's inline raster source (inlineImageUrl).
    src: ["http", "https", "data", "cid"],
  },
  strip: [...ACTIVE_TAGS],
  tagNames: Array.from(SANITIZER_TAG_NAMES),
};
export type InlinePart = { part: string; contentId: string; mime: string; data: string };
export type InlinePartIssue = { contentId: string; reason: string };
export interface HtmlInput extends Partial<SourceInput> {
  html: string;
  maxDepth: number;
  maxNodes: number;
  maxOutputBytes: number;
  outputBudgetErrorCode: string;
  producerKey?: string;
  producerEntryId?: string;
  title?: string;
  inlineParts?: readonly InlinePart[];
  inlinePartIssues?: readonly InlinePartIssue[];
  artifact?: boolean;
  showNotes?: boolean;
  mediaKind?: "audio" | "video";
  durationSec?: number;
}

export class Context extends ContentDraft {
  readonly localeGroups = new WeakMap<Element, string>();
  readonly pictureSources = new WeakMap<Element, Omit<ResourceVariant, "id">[]>();
  readonly citations = new Map<string, number>();
  readonly referencedAnchors = new Set<string>();
  readonly footnoteTargets = new Set<string>();
  readonly targets = new Map<string, string | null>();
  readonly pending: Array<{ node: Extract<Inline, { func: "link" | "ref" }>; anchor: string }> = [];
  readonly outputBudget: Utf8Budget;
  readonly rulesApplied = new Set(["generic.sanitize-html@1", "generic.hast-to-content@1"]);
  readonly baseUri: string | undefined;
  readonly producerKey: string;
  readonly producerEntryId: string | undefined;
  readonly parts: Map<string, InlinePart>;
  readonly partIssues: Map<string, string>;
  inlineImageCharacters = 0;
  tableSlots = 1_000_000;

  constructor(readonly input: HtmlInput) {
    super({
      ...input, raw: input.raw ?? input.html, kind: input.kind ?? "html",
      sourceId: input.sourceId ?? input.producerEntryId,
    });
    this.baseUri = input.baseUri;
    this.producerKey = input.producerKey ?? "generic";
    this.producerEntryId = input.producerEntryId;
    this.outputBudget = new Utf8Budget(input.maxOutputBytes, input.outputBudgetErrorCode);
    this.parts = new Map(input.inlineParts?.map((part) => [part.contentId, part]));
    this.partIssues = new Map(input.inlinePartIssues?.map(({ contentId, reason }) => [contentId, reason]));
    if (input.artifact) this.doc.meta.workKind = "artifact";
    if (input.showNotes) {
      const media = input.mediaKind ?? "audio";
      this.doc.meta.primaryMedia = this.resource(media, [{
        mime: media + "/*", locator: { kind: "missing", reason: "host-player" },
      }]);
      const ms = Math.round((input.durationSec ?? 0) * 1000);
      if (Number.isSafeInteger(ms) && ms > 0) this.doc.resources[0]!.durationMs = ms;
    }
  }

  loc(path: string): SourceLoc {
    return this.doc.sources[0]?.kind === "markdown" ? { kind: "path", path } : { kind: "dom", path };
  }

  anchor(element: Element, node: { id: string; label?: string }) {
    const name = sourceAnchor(element, this, true);
    if (name) {
      node.label ??= name;
      const previous = this.targets.get(name);
      this.targets.set(name, previous === undefined || previous === node.id ? node.id : null);
    }
  }

  resolveAnchors(body: Block[]) {
    if (!this.pending.length) return;
    // Paragraph splitting, layout removal and whitespace normalization can
    // discard a source target. Only link to nodes in the final containment tree.
    const emitted = new Map<string, ContentNode["func"]>();
    walkContent(body, (node) => { emitted.set(node.id, node.func); });
    for (const { node, anchor } of this.pending) {
      if (!emitted.has(node.id)) continue;
      const target = this.targets.get(anchor);
      const kind = target && emitted.get(target);
      const wrongKind = node.func === "ref" && node.kind === "footnote" && kind && kind !== "q.footnote";
      if (target && kind && !wrongKind) node.dest = { kind: "node", target };
      else this.doc.diagnostics.push({
        stage: "normalize", severity: "warning", node: node.id, code: "UNRESOLVED_FRAGMENT",
        detail: target === null ? "Multiple local targets" : wrongKind ? "Wrong local target kind" : "No local target",
      });
    }
  }
}

type SourceLoss = { code: string; fallback: string; sourcePath: string; sourceTag: string };

export function loss(context: Context, value: SourceLoss) {
  const { code, sourceTag, sourcePath, fallback } = value;
  const reason = code + "." + sourceTag;
  context.outputBudget.consumeString(reason + sourcePath);
  const evidence = context.record(context.loc(sourcePath), [],
    code.startsWith("UNSAFE") || code === "ACTIVE_CONTENT_DROPPED" ? "blocked" : "excluded", reason);
  context.doc.diagnostics.push({
    stage: "normalize", code, severity: "warning", evidence: [evidence], detail: sourceTag + "." + fallback,
  });
}

export function language(element: Element): Pick<Block, "lang" | "dir"> {
  const lang = propertyString(element, "lang")?.trim();
  const dir = propertyString(element, "dir")?.toLowerCase();
  return { ...(lang ? { lang } : {}), ...(dir === "ltr" || dir === "rtl" || dir === "auto" ? { dir } : {}) };
}

export function safeDest(raw: string, baseUri?: string): Dest | undefined {
  const url = safeUrl(raw, baseUri, "link");
  if (url?.startsWith("mailto:")) {
    const address = url.slice(7);
    if (address.length <= 4096 && /^[^@:/?#\s]+@[^@:/?#\s]+(?:\?|$)/u.test(address)) return { kind: "email", address };
  }
  return url && isWebUrl(url) ? { kind: "url", url } : undefined;
}

export function isElement(node: Nodes): node is Element {
  return node.type === "element";
}

export function isText(node: Nodes): node is Text {
  return node.type === "text";
}

export function propertyString(element: Element, name: string) {
  const value = element.properties[name];
  if (typeof value === "string" || typeof value === "number")
    return String(value);
  return undefined;
}

export function hasProperty(element: Element, name: string) {
  return Object.prototype.hasOwnProperty.call(element.properties, name);
}

export function classNames(element: Element) {
  const value: unknown = element.properties.className;
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") return value.split(/\s+/u).filter(Boolean);
  return [];
}

export function hasClass(element: Element, value: string) {
  return classNames(element).includes(value);
}

export function textContent(node: Nodes): string {
  if (isText(node)) return node.value;
  if ("children" in node)
    return node.children.map((child) => textContent(child)).join("");
  return "";
}

/** Code text where <br> is a line end: Medium writes <pre><span>line<br/>line</span></pre>. */
export function codeText(node: Nodes): string {
  if (isText(node)) return node.value;
  if (isElement(node) && node.tagName === "br") return "\n";
  if ("children" in node)
    return node.children.map((child) => codeText(child)).join("");
  return "";
}

export function elementPath(parentPath: string, element: Element, childIndex: number) {
  return `${parentPath}/${element.tagName}[${childIndex}]`;
}

export function bounded(context: Context, value: string) {
  return context.outputBudget.consumeString(value);
}

function safeUrl(
  rawValue: string,
  baseUri: string | undefined,
  purpose: "image" | "link",
) {
  const value = rawValue.trim();
  if (!value) return undefined;
  try {
    const parsed = new URL(value, baseUri);
    if (parsed.username || parsed.password) return undefined;
    if (purpose === "link" && parsed.protocol === "mailto:")
      return parsed.toString();
    if (!["http:", "https:"].includes(parsed.protocol)) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function fragmentIdentifier(value: string | undefined) {
  if (!value) return undefined;
  let identifier = value.startsWith("#") ? value.slice(1) : value;
  try {
    identifier = decodeURIComponent(identifier);
  } catch {}
  return identifier.replace(/^user-content-/u, "").trim() || undefined;
}

export function sourceAnchor(element: Element, context: Context, preserve = false) {
  // id and name carry the sanitizer's clobber prefix. A fragment in an href does not.
  for (const key of element.tagName === "a" ? ["id", "name"] : ["id"]) {
    const anchor = fragmentIdentifier(propertyString(element, key)?.replace(/^reader-/u, ""));
    if (anchor && (preserve || context.referencedAnchors.has(anchor))) return bounded(context, anchor);
  }
  return undefined;
}

export function sameDocumentTargetAnchor(
  rawHref: string,
  baseUri: string | undefined,
) {
  const value = rawHref.trim();
  if (!value) return undefined;
  if (value.startsWith("#")) return fragmentIdentifier(value);
  if (!baseUri) return undefined;
  try {
    const target = new URL(value, baseUri);
    const base = new URL(baseUri);
    if (
      !target.hash ||
      target.origin !== base.origin ||
      target.pathname !== base.pathname ||
      target.search !== base.search
    )
      return undefined;
    return fragmentIdentifier(target.hash);
  } catch {
    return undefined;
  }
}

export function descendants(element: Element, predicate: (value: Element) => boolean) {
  const values: Element[] = [];
  const visit = (node: Nodes) => {
    if (!isElement(node)) return;
    if (predicate(node)) values.push(node);
    for (const child of node.children) visit(child);
  };
  for (const child of element.children) visit(child);
  return values;
}

function escapedXml(value: string, context: Context, attribute: boolean) {
  const pattern = attribute ? /[&<>"]/gu : /[&<>]/gu;
  let bytes = 0;
  let cursor = 0;
  for (const match of value.matchAll(pattern)) {
    bytes += utf8ByteLength(value.slice(cursor, match.index));
    bytes += match[0] === "&" ? 5 : match[0] === '"' ? 6 : 4;
    cursor = match.index + 1;
  }
  bytes += utf8ByteLength(value.slice(cursor));
  context.outputBudget.consumeBytes(bytes);
  const text = value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return attribute ? text.replaceAll('"', "&quot;") : text;
}

export function serializeMathMl(root: Nodes, context: Context): string {
  const chunks: string[] = [];
  const append = (value: string) => chunks.push(bounded(context, value));
  const visit = (node: Nodes): void => {
    if (isText(node)) {
      chunks.push(escapedXml(node.value, context, false));
      return;
    }
    if (!isElement(node)) return;
    append(`<${node.tagName}`);
    for (const [name, value] of Object.entries(node.properties)) {
      if (typeof value !== "string" && typeof value !== "number") continue;
      append(` ${name === "rowSpan" ? "rowspan" : name}="`);
      chunks.push(escapedXml(String(value), context, true));
      append('"');
    }
    append(">");
    for (const child of node.children) visit(child);
    append(`</${node.tagName}>`);
  };
  visit(root);
  return chunks.join("");
}

export function isFootnoteBacklink(element: Element) {
  return propertyString(element, "role") === "doc-backlink" ||
    hasProperty(element, "dataFootnoteBackref");
}

/** KaTeX and Pandoc mark display math with a class: <span class="katex-display">, <span class="math display">. */
export function isDisplayMathElement(element: Element) {
  return (hasClass(element, "math") && hasClass(element, "display")) || hasClass(element, "katex-display");
}

const MAX_INLINE_IMAGES_CHARACTERS = 6 * 1024 * 1024;
/** Lazy loaders park a 1×1 GIF of a few dozen bytes in src; an embedded figure is kilobytes. */
const MIN_INLINE_IMAGE_BYTES = 512;
/** Compact vector diagrams (such as xml2rfc SVG figures) can be smaller than raster PNGs. */
const MIN_INLINE_SVG_BYTES = 128;
const W3C_XMLNS_URL =
  /xmlns(?::[a-z]+)?=["']http:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink|XML\/1998\/namespace)["']/giu;

function decodeBase64Utf8(base64: string): string | undefined {
  try {
    if (typeof atob !== "function") return undefined;
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return undefined;
  }
}

function isSafeVectorDiagramSvg(svgText: string): boolean {
  const trimmed = svgText.replace(/^\uFEFF/u, "").trimStart();
  if (!/^(?:<\?xml[\s\S]*?\?>\s*)?<svg\b/iu.test(trimmed)) return false;
  if (!/<\/svg\s*>/iu.test(trimmed)) return false;
  if (!/<(?:path|line|rect|circle|ellipse|polygon|polyline|text)\b/iu.test(trimmed)) return false;
  if (
    /<\/?(?:script|foreignobject|iframe|embed|object|audio|video|image|a|style|feimage|animate|set|use|!doctype|!entity)\b/iu.test(
      trimmed,
    )
  ) {
    return false;
  }
  if (/\s+on[a-z]+\s*=/iu.test(trimmed)) return false;
  if (/\b(?:javascript|vbscript)\s*:/iu.test(trimmed)) return false;
  if (/\bdata\s*:\s*(?!image\/(?:avif|gif|jpeg|png|webp)\b)/iu.test(trimmed)) return false;
  const withoutXmlns = trimmed.replace(W3C_XMLNS_URL, "");
  if (/(?:https?:|\/\/)/iu.test(withoutXmlns)) return false;
  return true;
}

/**
 * A figure the page embeds as base64 (harvard-annotated-transformer's PNGs, or sanitized
 * xml2rfc SVG diagrams), without the line breaks pages wrap it in: within the per-image
 * and per-document caps and larger than a placeholder, else undefined.
 */
function inlineImageUrl(raw: string, context: Context) {
  const value = raw.replace(/\s+/gu, "");
  if (!isInlineImageUrl(value)) return undefined;
  const comma = value.indexOf(",");
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const decodedBytes = Math.floor(((value.length - comma - 1) * 3) / 4) - padding;
  if (value.startsWith("data:image/svg+xml;base64,")) {
    if (decodedBytes < MIN_INLINE_SVG_BYTES) return undefined;
    const svgText = decodeBase64Utf8(value.slice(comma + 1));
    if (!svgText || !isSafeVectorDiagramSvg(svgText)) return undefined;
  } else if (decodedBytes < MIN_INLINE_IMAGE_BYTES) {
    return undefined;
  }
  if (context.inlineImageCharacters + value.length > MAX_INLINE_IMAGES_CHARACTERS) return undefined;
  context.inlineImageCharacters += value.length;
  context.rulesApplied.add("reader.inline-image");
  return value;
}

const HAST_ALWAYS_SIZING_WRAPPER_TAGS = new Set(["figure", "picture", "a", "span"]);
const HAST_CONDITIONAL_SIZING_CONTAINER_TAGS = new Set([
  "td",
  "th",
  "div",
  "p",
  "table",
  "center",
]);
const HAST_PROSE_STRUCTURAL_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "blockquote",
  "ul",
  "ol",
]);

function hastTextContentLength(node: Nodes): number {
  let raw = "";
  const collect = (n: Nodes) => {
    if (n.type === "text") {
      raw += n.value;
      return;
    }
    if ("children" in n && Array.isArray(n.children)) {
      for (const c of n.children) collect(c);
    }
  };
  collect(node);
  return raw.replace(/\s+/gu, " ").trim().length;
}

function isHastSingleImageSizingContainer(node: Element): boolean {
  if (HAST_ALWAYS_SIZING_WRAPPER_TAGS.has(node.tagName)) {
    return descendants(node, (c) => c.tagName === "img").length === 1;
  }
  if (!HAST_CONDITIONAL_SIZING_CONTAINER_TAGS.has(node.tagName)) return false;
  if (descendants(node, (c) => c.tagName === "img").length !== 1) return false;
  if (descendants(node, (c) => HAST_PROSE_STRUCTURAL_TAGS.has(c.tagName)).length > 0) {
    return false;
  }
  return hastTextContentLength(node) <= 120;
}

function hastOwnMaxDisplayWidth(node: Element): number | undefined {
  let cap = parseHtmlPixelAttr(propertyString(node, "dataMaxDisplayWidth"));
  cap = minDefinedCap(cap, parseStyleMaxPixelWidth(propertyString(node, "style")));
  cap = minDefinedCap(cap, parseUtilityClassMaxPixelWidth(classNames(node).join(" ")));
  if (node.tagName === "td" || node.tagName === "th" || node.tagName === "table") {
    cap = minDefinedCap(cap, parseHtmlPixelAttr(propertyString(node, "width")));
  }
  return cap;
}

/**
 * Before `rehype-sanitize` strips `style` attributes and non-whitelisted classes, propagate
 * any explicit display-width cap declared on `<img>` or its single-image sizing ancestors
 * (`<figure>`, `<picture>`, `<a>`, `<span>`, `<td>`, `<th>`, `<div>`, `<p>`, `<table>`) into `data-max-display-width`.
 */
function preserveAuthoredImageDisplayWidths(root: Root, hasImages: boolean) {
  if (!hasImages) return;
  const walk = (node: Nodes, parentCap?: number) => {
    if (!isElement(node)) return;
    const ownCap = hastOwnMaxDisplayWidth(node);
    if (node.tagName === "img") {
      const effectiveCap = minDefinedCap(ownCap, parentCap);
      if (effectiveCap !== undefined) {
        node.properties.dataMaxDisplayWidth = String(effectiveCap);
      }
      return;
    }
    const nextCap = minDefinedCap(ownCap, parentCap);
    const propagateCap =
      nextCap !== undefined && isHastSingleImageSizingContainer(node) ? nextCap : undefined;
    for (const child of node.children) {
      walk(child, propagateCap);
    }
  };
  for (const child of root.children) {
    walk(child, undefined);
  }
}

/**
 * Separates intrinsic aspect-ratio dimensions (`width` + `height` pair) from authored display-width caps
 * (`style="width/max-width: ..."`, ancestor cell/wrapper caps, utility classes, or single-sided HTML `width="N"`)
 * and pixel density descriptors (`dpr > 1`).
 */
function declaredImageGeometry(
  element: Element,
  url: string,
): {
  dpr?: number;
  intrinsic?: { width: number; height: number };
  maxDisplayWidth?: number;
} {
  const width = parseHtmlPixelAttr(propertyString(element, "width"));
  const height = parseHtmlPixelAttr(propertyString(element, "height"));
  const styleCap = parseHtmlPixelAttr(propertyString(element, "dataMaxDisplayWidth"));
  const rawDpr = Number.parseFloat(propertyString(element, "dataDpr") ?? "");
  const dprCandidate =
    Number.isFinite(rawDpr) && rawDpr > 1 && rawDpr <= 8
      ? rawDpr
      : inferImageDprFromUrl(url);

  const intrinsic = width !== undefined && height !== undefined ? { width, height } : undefined;
  let maxDisplayWidth: number | undefined;
  if (styleCap !== undefined) {
    maxDisplayWidth = width !== undefined ? Math.min(styleCap, width) : styleCap;
  } else if (width !== undefined && height === undefined) {
    maxDisplayWidth = width;
  }
  return {
    ...(dprCandidate !== undefined ? { dpr: dprCandidate } : {}),
    ...(intrinsic ? { intrinsic } : {}),
    ...(maxDisplayWidth !== undefined ? { maxDisplayWidth } : {}),
  };
}

export function languageFromCode(element: Element) {
  const token = classNames(element).find((value: string) =>
    /^(?:lang|language|highlight-source|hljs-|brush:\s*)/u.test(value),
  );
  const fromClass = token?.replace(/^(?:lang-|language-|highlight-source-|hljs-|brush:\s*)/u, "");
  const fromData = propertyString(element, "dataLang") ?? propertyString(element, "dataLanguage");
  const lang = (fromClass || fromData || "").toLowerCase();
  return lang && lang !== "none" && lang !== "text" && lang !== "plaintext" ? lang : null;
}

export function integerProperty(element: Element, name: string) {
  const parsed = Number(propertyString(element, name));
  return Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed, 1_000) : 1;
}

export function isFootnoteSection(element: Element) {
  const id = propertyString(element, "id")
    ?.replace(/^reader-/u, "")
    .toLowerCase();
  return (
    propertyString(element, "role") === "doc-endnotes" ||
    classNames(element).some((name) => /^footnotes\d*$/u.test(name)) ||
    hasClass(element, "mw-references") ||
    hasClass(element, "footnote-list") ||
    id === "footnotes"
  );
}

export function containsFlowElement(element: Element): boolean {
  return element.children.some((child) => {
    if (!isElement(child)) return false;
    if (
      FLOW_ELEMENT_TAGS.has(child.tagName) ||
      isDisplayMathElement(child) ||
      (child.tagName === "math" && propertyString(child, "display") === "block")
    ) {
      return true;
    }
    return INLINE_CONTAINER_TAGS.has(child.tagName) && containsFlowElement(child);
  });
}

// Only elements that reach the flow path are checked: inline code inside a
// paragraph or a link goes through the phrasing path and never gets here.
export function isStandaloneBlockCode(element: Element) {
  return textContent(element).trim().includes("\n");
}

function auditTree(
  root: Root,
  maxDepth: number,
  maxNodes: number,
  context: Context,
) {
  let count = 0;
  let hasImages = false;
  const stack: { depth: number; node: Nodes; path: string; inNotes?: boolean }[] = root.children
    .map((node, index) => ({
      depth: 1,
      node,
      path: isElement(node)
        ? elementPath("root", node, index)
        : `root/text()[${index}]`,
    }))
    .reverse();
  while (stack.length) {
    const current = stack.pop()!;
    count += 1;
    if (count > maxNodes || current.depth > maxDepth)
      throw new Error("SOURCE_REPRESENTATION_BUDGET_EXCEEDED");
    if (!isElement(current.node)) continue;
    if (current.node.tagName === "li") {
      const first = current.node.children.find((c) => isElement(c) || (isText(c) && c.value.trim()));
      const container = first && isElement(first) && first.tagName === "p" ? first : current.node;
      const box = container.children.find((c) => isElement(c) || (isText(c) && c.value.trim()));
      if (box && isElement(box) && box.tagName === "input" && propertyString(box, "type") === "checkbox") {
        current.node.properties.dataChecked = String(Boolean(box.properties.checked));
        container.children.splice(container.children.indexOf(box), 1);
      }
    }
    if (ACTIVE_TAGS.has(current.node.tagName)) {
      loss(context, {
        code: "ACTIVE_CONTENT_DROPPED",
        fallback: "omitted",
        sourcePath: current.path,
        sourceTag: current.node.tagName,
      });
      continue;
    }
    if (!SANITIZER_TAG_NAMES.has(current.node.tagName)) {
      loss(context, {
        code: "UNSUPPORTED_ELEMENT",
        fallback: "children",
        sourcePath: current.path,
        sourceTag: current.node.tagName,
      });
    }
    if (current.node.tagName === "img") hasImages = true;
    if (current.node.tagName === "a") {
      // WordPress also writes an unmarked return arrow. The reader supplies its own backlinks.
      const [label] = current.node.children;
      if (current.inNotes && hasClass(current.node, "backlink") && current.node.children.length === 1 &&
          label && isText(label) && /^[↩↑]$/u.test(label.value.trim())) {
        current.node.properties.dataFootnoteBackref = true;
      }
      const href = propertyString(current.node, "href");
      const target = href?.includes("#") && label && !isFootnoteBacklink(current.node)
        ? sameDocumentTargetAnchor(href, context.baseUri) : undefined;
      if (target) context.referencedAnchors.add(target);
    }
    if (current.inNotes && current.node.tagName === "li") {
      const target = fragmentIdentifier(propertyString(current.node, "id"));
      if (target) context.footnoteTargets.add(target);
    }
    const inNotes = current.inNotes || isFootnoteSection(current.node);
    current.node.children.forEach((node, index) => {
      stack.push({
        depth: current.depth + 1,
        inNotes,
        node,
        path: isElement(node)
          ? elementPath(current.path, node, index)
          : `${current.path}/text()[${index}]`,
      });
    });
  }
  return hasImages;
}

// A plain lang attribute describes content, not a choice. Only group adjacent
// alternatives explicitly filtered by the publisher for one matching locale.
// An incomplete or repeated sequence must never hide a standalone passage.
function indexLocaleGroups(parent: Root | Element, context: Context) {
  const runs = new Map<string, Element[]>();
  let previous: string | undefined;
  let tagName: string | undefined;
  function flush() {
    // Some publishers put several consecutive paragraphs in each language.
    // Only pair corresponding positions in complete, equally sized runs.
    const variants = [...runs.values()];
    if (variants.length > 1 && variants.every((run) => run.length === variants[0]!.length)) {
      for (let i = 0; i < variants[0]!.length; i++) {
        const key = context.id("locale");
        for (const run of variants) context.localeGroups.set(run[i]!, key);
      }
    }
    runs.clear();
    previous = undefined;
    tagName = undefined;
  }
  for (const child of parent.children) {
    if (isText(child) && !child.value.trim()) continue;
    if (!isElement(child)) { flush(); continue; }
    const tag = child.tagName;
    const lang = propertyString(child, "lang")?.trim().toLowerCase();
    const filter = propertyString(child, "its-locale-filter-list")?.trim().toLowerCase();
    const type = propertyString(child, "its-locale-filter-type")?.trim().toLowerCase();
    if (lang && lang === filter && (!type || type === "include") && /^(?:p|span|img|table|ol|ul)$/u.test(tag)) {
      if ((runs.has(lang) && lang !== previous) || (tagName && tag !== tagName)) flush();
      const run = runs.get(lang);
      if (run) run.push(child);
      else runs.set(lang, [child]);
      previous = lang;
      tagName = tag;
    } else if (runs.size) flush();
    if (child.children.length) indexLocaleGroups(child, context);
  }
  flush();
}

export function parseSource(context: Context, tree?: Root): Root {
  const { html, maxDepth, maxNodes, outputBudgetErrorCode } = context.input;
  if (!htmlStructureWithinBudget(html, maxDepth, maxNodes)) throw new Error(outputBudgetErrorCode);
  const processor = unified().use(rehypeParse, { fragment: true }).use(rehypeSanitize, sanitizerSchema);
  const parsed = tree ?? processor.parse(html) as Root;
  const hasImages = auditTree(parsed, maxDepth, maxNodes, context);
  preserveAuthoredImageDisplayWidths(parsed, hasImages);
  const sanitized = processor.runSync(parsed) as Root;
  if (/its-locale-filter-list/iu.test(html)) indexLocaleGroups(sanitized, context);
  return sanitized;
}

function imageVariants(raw: string, context: Context): Omit<ResourceVariant, "id">[] {
  if (/^cid:/iu.test(raw)) {
    let key = raw.slice(4);
    try { key = decodeURIComponent(key); } catch { /* record the missing reference */ }
    const part = context.parts.get(key);
    if (part && !context.partIssues.has(key) && part.mime !== "image/svg+xml" &&
        part.data.startsWith("data:" + part.mime + ";base64,") && isInlineImageUrl(part.data)) {
      return [
        { mime: part.mime, locator: { kind: "inline", data: part.data } },
        { mime: part.mime, locator: { kind: "part", source: "capture", part: part.part } },
      ];
    }
    return [{ mime: "image/*", locator: { kind: "missing", reason: context.partIssues.get(key) ?? "missing" } }];
  }
  if (/^data:/iu.test(raw)) {
    const data = inlineImageUrl(raw, context);
    return data ? [{ mime: data.slice(5, data.indexOf(";")), locator: { kind: "inline", data } }] : [];
  }
  const url = safeUrl(raw, context.baseUri, "image");
  return url && isWebUrl(url) ? [{ mime: "image/*", locator: { kind: "remote", url } }] : [];
}

// Only a color-scheme query declares a themed rendition. A viewport-dependent
// crop may have different meaning and cannot substitute for the fallback.
export function registerPicture(picture: Element, context: Context) {
  const img = picture.children.find((node): node is Element => isElement(node) && node.tagName === "img");
  if (!img) return;
  const variants: Omit<ResourceVariant, "id">[] = [];
  for (const child of picture.children) {
    if (child === img || variants.length === 2) break;
    if (!isElement(child) || child.tagName !== "source") continue;
    const mime = propertyString(child, "type")?.split(";")[0]?.trim().toLowerCase();
    if (mime && !DISPLAYABLE_SOURCE_TYPE.test(mime)) continue;
    const media = propertyString(child, "media")?.trim() ?? "";
    const scheme = /^(?:(?:only\s+)?screen\s+and\s+)?\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/iu.exec(media)?.[1]?.toLowerCase();
    if (media && (!scheme || variants.some((v) => v.theme === scheme))) continue;
    const candidate = largestSrcsetCandidate(propertyString(child, "dataSrcset") ?? propertyString(child, "srcSet"));
    if (!candidate) continue;
    const url = safeUrl(candidate.url, context.baseUri, "image");
    if (!url || !isWebUrl(url)) continue;
    // No later source is selectable once an unconditional source has matched.
    if (scheme !== "dark" && scheme !== "light") break;
    variants.push({
      theme: scheme, mime: mime || "image/*", locator: { kind: "remote", url },
      ...(candidate.density > 1 && candidate.density <= 8 ? { density: candidate.density } : {}),
    });
  }
  if (variants.length) context.pictureSources.set(img, variants);
}

export function imageFromElement(element: Element, path: string, context: Context): Inline | undefined {
  const src = propertyString(element, "src")?.trim() ?? "";
  const alt = propertyString(element, "alt");
  const title = propertyString(element, "title")?.trim();
  const variants = imageVariants(src, context);
  const alternates = context.pictureSources.get(element);
  if (alternates) {
    variants.push(...alternates);
    context.rulesApplied.add("html.picture-color-scheme@1");
  }
  const variant = variants[0];
  if (!variant) {
    loss(context, { code: "UNSAFE_IMAGE_DROPPED", fallback: alt?.trim() ? "text" : "omitted", sourcePath: path, sourceTag: "img" });
    return alt?.trim() ? context.text(bounded(context, alt.trim())) : undefined;
  }
  const url = variant.locator.kind === "remote" ? variant.locator.url : src;
  const tracking = trackingPixelRule({
    alt, height: propertyString(element, "height"), width: propertyString(element, "width"),
    producerKey: context.producerKey, producerEntryId: context.producerEntryId, title, url,
  });
  if (tracking) {
    context.rulesApplied.add(tracking);
    loss(context, { code: "TRACKING_PIXEL_DROPPED", fallback: "omitted", sourcePath: path, sourceTag: "img" });
    return undefined;
  }
  const geometry = declaredImageGeometry(element, url);
  const widthPx = parseHtmlPixelAttr(propertyString(element, "width"));
  const heightPx = parseHtmlPixelAttr(propertyString(element, "height"));
  const maxWidthPx = geometry.maxDisplayWidth;
  const box = {
    ...(widthPx ? { widthPx } : {}), ...(heightPx ? { heightPx } : {}), ...(maxWidthPx ? { maxWidthPx } : {}),
  };
  // Author CSS sizes are use-site constraints. They do not prove the resource's intrinsic dimensions.
  if (geometry.dpr && !variant.theme) variant.density = geometry.dpr;
  const key = url + "\0" + (geometry.dpr ?? 1) + (alternates ? "\0" + JSON.stringify(alternates) : "");
  const source = context.resource("image", variants, key);
  const id = context.id();
  const classes = classNames(element).join(" ");
  const role: Image["role"] = /(?:^|\s)(?:emoji|emoticon|twemoji)(?:$|\s)/iu.test(classes) ? "emoji"
    : /(?:^|\s)(?:avatar|gravatar)(?:$|\s)/iu.test(classes) ? "avatar"
    : /(?:^|\s)(?:logo|brand-logo)(?:$|\s)/iu.test(classes) ? "logo"
    : /(?:^|\s)(?:icon|social-icon)(?:$|\s)/iu.test(classes) ? "icon" : "unknown";
  if (role !== "unknown") context.assess(id, "role", "html.image-role", context.loc(path), "medium");
  if (variant.locator.kind === "missing") {
    const evidence = context.record(context.loc(path), [], "deferred", variant.locator.reason);
    context.doc.diagnostics.push({ node: id, stage: "capture", severity: "warning", code: "MIME_IMAGE_MISSING",
      detail: variant.locator.reason, evidence: [evidence] });
  }
  return {
    id, func: "image", source, role, ...language(element),
    ...(alt !== undefined ? { alt: bounded(context, alt) } : {}), ...(title ? { title: bounded(context, title) } : {}),
    ...(Object.keys(box).length ? { sourceBox: box } : {}),
  };
}
