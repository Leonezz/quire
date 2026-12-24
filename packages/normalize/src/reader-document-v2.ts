import type {
  Element,
  ElementContent,
  Nodes,
  Root,
  RootContent,
  Text,
} from "hast";
import rehypeParse from "rehype-parse";
import rehypeSanitize, {
  defaultSchema,
  type Options as SanitizeOptions,
} from "rehype-sanitize";
import { unified } from "unified";

import {
  isInlineImageUrl,
  READER_V2_CALLOUT_KINDS,
  readerDocumentV2Schema,
  type ReaderDocumentV2,
  type ReaderV2Algorithm,
  type ReaderV2CalloutKind,
  type ReaderV2Code,
  type ReaderV2DescriptionDetails,
  type ReaderV2DescriptionList,
  type ReaderV2DescriptionTerm,
  type ReaderV2FlowNode,
  type ReaderV2FootnoteDefinition,
  type ReaderV2Figure,
  type ReaderV2Image,
  type ReaderV2Loss,
  type ReaderV2Math,
  type ReaderV2PhrasingNode,
  type ReaderV2TableCell,
  type ReaderV2TableRow,
  type ReaderV2TableSection,
} from "./reader-document-v2-contract";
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
const INLINE_CONTAINER_TAGS = new Set(["font", "span", "b", "i", "em", "strong", "small", "big", "center"]);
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
const FLOW_ELEMENT_TAGS = new Set([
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
const PHRASING_PARENT_TYPES = {
  b: "strong",
  cite: "cite",
  del: "delete",
  dfn: "strong",
  em: "emphasis",
  i: "emphasis",
  ins: "insert",
  kbd: "keyboard",
  mark: "mark",
  q: "quote",
  s: "delete",
  strong: "strong",
  sub: "subscript",
  sup: "superscript",
  var: "emphasis",
} as const;
const SANITIZER_SCHEMA_ID = "reader-html.v2";
const SANITIZER_TAG_NAMES = new Set([
  ...(defaultSchema.tagNames ?? []),
  "abbr",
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

const sanitizerSchema: SanitizeOptions = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    "*": appendAttributes("*", ["className", "dir", "id", "lang", "role"]),
    a: appendAttributes("a", [
      "dataFootnoteBackref",
      "dataFootnoteRef",
      "id",
      "role",
    ]),
    abbr: appendAttributes("abbr", ["title"]),
    annotation: ["encoding"],
    blockquote: appendAttributes("blockquote", ["dataCallout"]),
    code: appendAttributes("code", ["className"]),
    div: appendAttributes("div", ["className", "dataAlgorithmLine", "dataIndent", "dataLine", "role"]),
    dl: appendAttributes("dl", ["dataVariant"]),
    figure: appendAttributes("figure", ["dataReaderAlgorithm"]),
    img: appendAttributes("img", [
      "alt",
      "dataDpr",
      "dataMaxDisplayWidth",
      "height",
      "src",
      "title",
      "width",
    ]),
    math: ["display", "id", "mathVariant", "title"],
    // The default list policy keeps only the GFM task-list class.
    ol: ["className", ...(defaultSchema.attributes?.ol ?? [])],
    pre: appendAttributes("pre", ["className", "dataLang", "dataLanguage", "dataMeta"]),
    ul: ["className", ...(defaultSchema.attributes?.ul ?? [])],
    section: appendAttributes("section", ["className", "role"]),
    span: appendAttributes("span", ["className", "role"]),
    td: appendAttributes("td", ["align", "colSpan", "rowSpan"]),
    th: appendAttributes("th", ["align", "colSpan", "rowSpan", "scope"]),
  },
  clobberPrefix: "reader-",
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https", "mailto"],
    // data: only survives as an image's inline raster source (inlineImageUrl).
    src: ["http", "https", "data"],
  },
  strip: [...ACTIVE_TAGS],
  tagNames: Array.from(SANITIZER_TAG_NAMES),
};

type Context = {
  baseUri?: string;
  referencedAnchors: Set<string>;
  footnoteTargets: Set<string>;
  /** Characters of base64 inline images kept so far, against MAX_INLINE_IMAGES_CHARACTERS. */
  inlineImageCharacters: number;
  losses: ReaderV2Loss[];
  outputBudget: Utf8Budget;
  producerEntryId?: string;
  producerKey: string;
  rulesApplied: Set<string>;
};

type MappedFlow = ReaderV2FlowNode | ReaderV2FlowNode[] | undefined;

function isElement(node: Nodes): node is Element {
  return node.type === "element";
}

function isText(node: Nodes): node is Text {
  return node.type === "text";
}

function propertyString(element: Element, name: string) {
  const value = element.properties[name];
  if (typeof value === "string" || typeof value === "number")
    return String(value);
  return undefined;
}

function hasProperty(element: Element, name: string) {
  return Object.prototype.hasOwnProperty.call(element.properties, name);
}

function classNames(element: Element) {
  const value: unknown = element.properties.className;
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") return value.split(/\s+/u).filter(Boolean);
  return [];
}

function hasClass(element: Element, value: string) {
  return classNames(element).includes(value);
}

function textContent(node: Nodes): string {
  if (isText(node)) return node.value;
  if ("children" in node)
    return node.children.map((child) => textContent(child)).join("");
  return "";
}

/** Code text where <br> is a line end: Medium writes <pre><span>line<br/>line</span></pre>. */
function codeText(node: Nodes): string {
  if (isText(node)) return node.value;
  if (isElement(node) && node.tagName === "br") return "\n";
  if ("children" in node)
    return node.children.map((child) => codeText(child)).join("");
  return "";
}

function elementPath(parentPath: string, element: Element, childIndex: number) {
  return `${parentPath}/${element.tagName}[${childIndex}]`;
}

function loss(context: Context, value: ReaderV2Loss) {
  context.outputBudget.consumeString(value.code);
  context.outputBudget.consumeString(value.fallback);
  context.outputBudget.consumeString(value.sourcePath);
  context.outputBudget.consumeString(value.sourceTag);
  context.losses.push(value);
}

function bounded(context: Context, value: string) {
  return context.outputBudget.consumeString(value);
}

function boundedNullable(context: Context, value: string | null | undefined) {
  return value === null || value === undefined ? null : bounded(context, value);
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

function fragmentIdentifier(value: string | undefined) {
  if (!value) return undefined;
  let identifier = value.startsWith("#") ? value.slice(1) : value;
  try {
    identifier = decodeURIComponent(identifier);
  } catch {}
  return identifier.replace(/^user-content-/u, "").trim() || undefined;
}

function normalizedIdentifier(value: string | undefined) {
  const identifier = fragmentIdentifier(value?.replace(/^reader-/u, ""));
  if (!identifier) return undefined;
  const match = /^(?:fn(?:ref)?|footnote)(?:[-_:]?)(.+)$/iu.exec(identifier);
  const normalized = (match?.[1] ?? identifier).trim();
  return normalized || undefined;
}

function sourceAnchor(element: Element, context: Context, preserve = false) {
  // id and name carry the sanitizer's clobber prefix. A fragment in an href does not.
  for (const key of element.tagName === "a" ? ["id", "name"] : ["id"]) {
    const anchor = fragmentIdentifier(propertyString(element, key)?.replace(/^reader-/u, ""));
    if (anchor && (preserve || context.referencedAnchors.has(anchor))) return bounded(context, anchor);
  }
  return undefined;
}

function sameDocumentTargetAnchor(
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

function normalizeText(value: string) {
  return value.replace(/\s+/gu, " ");
}

function isEscaped(value: string, index: number) {
  let slashCount = 0;
  for (
    let cursor = index - 1;
    cursor >= 0 && value[cursor] === "\\";
    cursor -= 1
  )
    slashCount += 1;
  return slashCount % 2 === 1;
}

function findNextUnescaped(value: string, token: string, fromIndex: number) {
  let index = value.indexOf(token, fromIndex);
  while (index >= 0 && isEscaped(value, index))
    index = value.indexOf(token, index + 1);
  return index;
}

function inlineMathRanges(value: string) {
  const ranges: Array<{ end: number; source: string; start: number }> = [];
  let cursor = 0;
  while (cursor < value.length) {
    if (value.startsWith("\\(", cursor) && !isEscaped(value, cursor)) {
      const end = findNextUnescaped(value, "\\)", cursor + 2);
      if (end >= 0) {
        ranges.push({
          end: end + 2,
          source: value.slice(cursor + 2, end),
          start: cursor,
        });
        cursor = end + 2;
        continue;
      }
    }

    if (
      value[cursor] === "$" &&
      !isEscaped(value, cursor) &&
      value[cursor + 1] !== "$" &&
      !/\s/u.test(value[cursor + 1] ?? "")
    ) {
      const closing = findNextUnescaped(value, "$", cursor + 1);
      if (closing >= 0) {
        const source = value.slice(cursor + 1, closing);
        const previous = value[closing - 1] ?? "";
        const next = value[closing + 1] ?? "";
        const isConservativeMath =
          source.length > 0 &&
          !source.includes("\n") &&
          !/\s/u.test(previous) &&
          next !== "$" &&
          !/[A-Za-z0-9_]/u.test(next) &&
          !/^[0-9.,]+$/u.test(source);
        if (isConservativeMath) {
          ranges.push({ end: closing + 1, source, start: cursor });
          cursor = closing + 1;
          continue;
        }
      }
    }
    cursor += 1;
  }
  return ranges;
}

/** Text that is only \[…\] / $$…$$ formulas, one display formula per pair: eugeneyan.com writes two in one text run. */
function displayMathFromDelimitedText(
  value: string,
  context: Context,
): ReaderV2Math[] | undefined {
  const sources: string[] = [];
  let cursor = value.length - value.trimStart().length;
  while (cursor < value.length) {
    const opening = value.startsWith("\\[", cursor) ? "\\[" : value.startsWith("$$", cursor) ? "$$" : undefined;
    if (!opening) return undefined;
    const end = findNextUnescaped(value, opening === "\\[" ? "\\]" : "$$", cursor + 2);
    if (end < 0) return undefined;
    const source = value.slice(cursor + 2, end).trim();
    if (!source) return undefined;
    sources.push(source);
    cursor = end + 2;
    while (cursor < value.length && /\s/u.test(value[cursor] ?? "")) cursor += 1;
  }
  return sources.length
    ? sources.map((source) => ({
        display: true,
        format: "tex",
        label: null,
        type: "math",
        value: bounded(context, source),
      }))
    : undefined;
}

function phrasingFromText(
  value: string,
  context: Context,
): ReaderV2PhrasingNode[] {
  const result: ReaderV2PhrasingNode[] = [];
  let cursor = 0;
  for (const range of inlineMathRanges(value)) {
    const prefix = normalizeText(value.slice(cursor, range.start));
    if (prefix) result.push({ type: "text", value: bounded(context, prefix) });
    const source = range.source.trim();
    if (source)
      result.push({
        display: false,
        format: "tex",
        label: null,
        type: "math",
        value: bounded(context, source),
      });
    else {
      const fallback = normalizeText(value.slice(range.start, range.end));
      if (fallback)
        result.push({ type: "text", value: bounded(context, fallback) });
    }
    cursor = range.end;
  }
  const suffix = normalizeText(value.slice(cursor));
  if (suffix) result.push({ type: "text", value: bounded(context, suffix) });
  return result;
}

const DISPLAY_TEX_ENVIRONMENT =
  /\\begin\{(equation\*?|align\*?|gather\*?|multline\*?)\}/gu;

type TextRunPiece = {
  end: number;
  node: Extract<ReaderV2PhrasingNode, { type: "break" | "text" }>;
  start: number;
};

function displayEnvironmentRanges(value: string) {
  const ranges: Array<{ end: number; source: string; start: number }> = [];
  // \[ … \] inside running text is display math too (a footnote holding a formula).
  for (const match of value.matchAll(/\\\[([\s\S]*?)\\\]/gu)) {
    const start = match.index;
    if (isEscaped(value, start)) continue;
    ranges.push({ end: start + match[0].length, source: match[1] ?? "", start });
  }
  for (const match of value.matchAll(DISPLAY_TEX_ENVIRONMENT)) {
    const start = match.index;
    if (isEscaped(value, start)) continue;
    if (ranges.at(-1)?.end && start < (ranges.at(-1)?.end ?? 0)) continue;
    const terminator = `\\end{${match[1]}}`;
    const endStart = findNextUnescaped(
      value,
      terminator,
      start + match[0].length,
    );
    if (endStart < 0) continue;
    const end = endStart + terminator.length;
    ranges.push({ ...withDelimiterWrapper(value, start, end), source: value.slice(start, end) });
  }
  // ruder.io also writes <p>\(<br>v_t = …<br>\)</p>: inline delimiters on lines of their own around a formula display it.
  for (const match of value.matchAll(/\\\([ \t]*\n([\s\S]*?)\n[ \t]*\\\)/gu)) {
    const start = match.index;
    const end = start + match[0].length;
    if (isEscaped(value, start) || ranges.some((range) => start < range.end && range.start < end)) continue;
    ranges.push({ end, source: match[1] ?? "", start });
  }
  return ranges.sort((a, b) => a.start - b.start);
}

const DISPLAY_ENVIRONMENT_WRAPPERS = [["\\(", "\\)"], ["$$", "$$"], ["$", "$"]] as const;

/** ruder.io writes <p>\(<br>\begin{align}…\end{align}<br>\)</p>: the delimiters around an environment belong to the formula, not the prose. */
function withDelimiterWrapper(value: string, start: number, end: number) {
  const before = value.slice(0, start).trimEnd();
  const after = value.slice(end);
  const afterStart = end + after.length - after.trimStart().length;
  for (const [opening, closing] of DISPLAY_ENVIRONMENT_WRAPPERS) {
    const openingStart = before.length - opening.length;
    if (
      before.endsWith(opening) &&
      !isEscaped(value, openingStart) &&
      value.startsWith(closing, afterStart)
    )
      return { end: afterStart + closing.length, start: openingStart };
  }
  return { end, start };
}

function textRunSlice(pieces: TextRunPiece[], start: number, end: number) {
  const result: ReaderV2PhrasingNode[] = [];
  for (const piece of pieces) {
    if (piece.end <= start || piece.start >= end) continue;
    if (piece.node.type === "break") {
      result.push(piece.node);
      continue;
    }
    const value = piece.node.value.slice(
      Math.max(start, piece.start) - piece.start,
      Math.min(end, piece.end) - piece.start,
    );
    if (value) result.push({ type: "text", value });
  }
  return result;
}

function flowFromParagraphPhrasing(
  children: ReaderV2PhrasingNode[],
  context: Context,
): ReaderV2FlowNode[] {
  const result: ReaderV2FlowNode[] = [];
  let pending: ReaderV2PhrasingNode[] = [];
  let foundDisplayMath = false;
  const flush = () => {
    const compact = compactPhrasing(pending, true);
    while (compact[0]?.type === "break") compact.shift();
    while (compact.at(-1)?.type === "break") compact.pop();
    if (compact.length) result.push({ children: compact, type: "paragraph" });
    pending = [];
  };

  for (let index = 0; index < children.length; ) {
    const node = children[index];
    if (node.type === "math" && node.display) {
      foundDisplayMath = true;
      flush();
      result.push(node);
      index += 1;
      continue;
    }
    if (node.type !== "text" && node.type !== "break") {
      pending.push(node);
      index += 1;
      continue;
    }

    const pieces: TextRunPiece[] = [];
    let value = "";
    while (index < children.length) {
      const candidate = children[index];
      if (candidate.type !== "text" && candidate.type !== "break") break;
      const pieceValue = candidate.type === "break" ? "\n" : candidate.value;
      pieces.push({
        end: value.length + pieceValue.length,
        node: candidate,
        start: value.length,
      });
      value += pieceValue;
      index += 1;
    }

    const ranges = displayEnvironmentRanges(value);
    if (!ranges.length) {
      pending.push(...pieces.map((piece) => piece.node));
      continue;
    }
    foundDisplayMath = true;
    let cursor = 0;
    for (const range of ranges) {
      pending.push(...textRunSlice(pieces, cursor, range.start));
      flush();
      context.rulesApplied.add("reader.tex-display-environment");
      result.push({
        display: true,
        format: "tex",
        label: null,
        type: "math",
        value: range.source.trim(),
      });
      cursor = range.end;
    }
    pending.push(...textRunSlice(pieces, cursor, value.length));
  }

  if (!foundDisplayMath) return paragraphsSplitOnDoubleBreaks(compactPhrasing(children, true));
  flush();
  return result;
}

/** Two <br> in a row inside one paragraph is how old hand-written pages separate paragraphs. */
function paragraphsSplitOnDoubleBreaks(children: ReaderV2PhrasingNode[]): ReaderV2FlowNode[] {
  const groups: ReaderV2PhrasingNode[][] = [[]];
  const isBreakLike = (node: ReaderV2PhrasingNode | undefined) =>
    node?.type === "break" || (node?.type === "text" && node.value.trim().length === 0);
  for (let index = 0; index < children.length; index += 1) {
    const node = children[index]!;
    // Two breaks with nothing but whitespace between them end the paragraph.
    if (node.type === "break") {
      let look = index + 1;
      while (children[look]?.type === "text" && children[look]!.type === "text" && (children[look] as { value: string }).value.trim().length === 0) look += 1;
      if (children[look]?.type === "break") {
        index = look;
        while (isBreakLike(children[index + 1])) index += 1;
        groups.push([]);
        continue;
      }
    }
    groups[groups.length - 1]!.push(node);
  }
  const paragraphs = groups
    .map((group) => {
      while (group[0]?.type === "break") group.shift();
      while (group.at(-1)?.type === "break") group.pop();
      return group;
    })
    .filter((group) => group.some((node) => node.type !== "text" || node.value.trim().length > 0))
    .map((group): ReaderV2FlowNode => ({ children: group, type: "paragraph" }));
  // A paragraph of nothing but spaces and breaks ("<p>&nbsp;</p>", "<p><br></p>") would only print as a blank gap.
  return paragraphs;
}

function normalizedHeadingIdentity(value: string) {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

function phrasingText(nodes: ReaderV2PhrasingNode[]): string {
  return nodes
    .map((node) => {
      if (
        node.type === "text" ||
        node.type === "inlineCode" ||
        node.type === "math"
      )
        return node.value;
      if (node.type === "image") return node.alt;
      if (node.type === "footnoteReference") return node.label;
      if (node.type === "break") return " ";
      return phrasingText(node.children);
    })
    .join("");
}

function removeLeadingDuplicateTitle(
  children: ReaderV2FlowNode[],
  title: string | undefined,
  path = "root",
): ReaderV2Loss | undefined {
  if (title === undefined) return undefined;
  const leading = children[0];
  if (
    leading?.type === "heading" &&
    normalizedHeadingIdentity(phrasingText(leading.children)) ===
      normalizedHeadingIdentity(title)
  ) {
    children.shift();
    return {
      code: "DUPLICATE_PAGE_TITLE_REMOVED",
      fallback: "omitted",
      sourcePath: `${path}/heading[0]`,
      sourceTag: `h${leading.depth}`,
    };
  }
  if (leading?.type === "section")
    return removeLeadingDuplicateTitle(
      leading.children,
      title,
      `${path}/section[0]`,
    );
  return undefined;
}

function compactPhrasing(nodes: ReaderV2PhrasingNode[], trimEdges: boolean) {
  const compact: ReaderV2PhrasingNode[] = [];
  for (const node of nodes) {
    if (node.type === "text") {
      if (!node.value) continue;
      const previous = compact.at(-1);
      if (previous?.type === "text") previous.value += node.value;
      else compact.push({ ...node });
    } else {
      compact.push(node);
    }
  }
  if (trimEdges && compact[0]?.type === "text")
    compact[0].value = compact[0].value.trimStart();
  const last = compact.at(-1);
  if (trimEdges && last?.type === "text") last.value = last.value.trimEnd();
  return compact.filter(
    (node) => node.type !== "text" || node.value.length > 0,
  );
}

function descendants(element: Element, predicate: (value: Element) => boolean) {
  const values: Element[] = [];
  const visit = (node: Nodes) => {
    if (!isElement(node)) return;
    if (predicate(node)) values.push(node);
    for (const child of node.children) visit(child);
  };
  for (const child of element.children) visit(child);
  return values;
}

function mathFromElement(
  element: Element,
  displayHint: boolean,
  context: Context,
): ReaderV2Math | undefined {
  const annotation = descendants(
    element,
    (candidate) =>
      candidate.tagName === "annotation" &&
      /(?:x-tex|tex)/iu.test(propertyString(candidate, "encoding") ?? ""),
  )[0];
  const rawValue = (
    annotation ? textContent(annotation) : textContent(element)
  ).trim();
  if (!rawValue) return undefined;
  if (element.tagName === "math" && !annotation) {
    return {
      display: displayHint || propertyString(element, "display") === "block",
      format: "mathml",
      label: boundedNullable(
        context,
        normalizedIdentifier(propertyString(element, "id")),
      ),
      type: "math",
      value: serializeMathMl(element, context),
    };
  }
  const delimiter =
    /^(?:\\\(([\s\S]*)\\\)|\\\[([\s\S]*)\\\]|\$\$([\s\S]*)\$\$|\$([\s\S]*)\$)$/u.exec(
      rawValue,
    );
  const value =
    (delimiter
      ? delimiter.slice(1).find((part) => part !== undefined)
      : rawValue
    )?.trim() ?? "";
  if (!value) return undefined;
  return {
    display:
      displayHint ||
      propertyString(element, "display") === "block" ||
      hasClass(element, "display") ||
      hasClass(element, "katex-display"),
    format: "tex",
    label: boundedNullable(
      context,
      normalizedIdentifier(propertyString(element, "id")),
    ),
    type: "math",
    value: bounded(context, value),
  };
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

function serializeMathMl(root: Nodes, context: Context): string {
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
      append(` ${name}="`);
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

// A note's address: #fn1, #fn-1 or #fn:1 (Pandoc, markdown-it, kramdown), #footnote-1 (Substack), #footnote2-1 (WordPress).
const FOOTNOTE_HREF = /#(?:reader-)?(?:user-content-)?(?:fn|footnote|cite_note)(?:[-_:\d]|$)/iu;

function isFootnoteBacklink(element: Element) {
  return propertyString(element, "role") === "doc-backlink" ||
    hasProperty(element, "dataFootnoteBackref");
}

function footnoteReference(
  element: Element,
  context: Context,
): ReaderV2PhrasingNode | undefined {
  const directAnchor =
    element.tagName === "a" &&
    (propertyString(element, "role") === "doc-noteref" ||
      hasProperty(element, "dataFootnoteRef"));
  if (element.tagName !== "sup" && !directAnchor) return undefined;
  const anchor = directAnchor
    ? element
    : descendants(
        element,
        (candidate) =>
          candidate.tagName === "a" &&
          (propertyString(candidate, "role") === "doc-noteref" ||
            hasProperty(candidate, "dataFootnoteRef") ||
            FOOTNOTE_HREF.test(propertyString(candidate, "href") ?? "")),
      )[0];
  // Readability writes the reference as an absolute URL of this page; a note on another page is a plain link.
  // An id on <sup> labels this occurrence. It is not evidence of a note (e.g. a table's †).
  if (!anchor) return undefined;
  const target = sameDocumentTargetAnchor(propertyString(anchor, "href") ?? "", context.baseUri);
  if (!target || !context.footnoteTargets.has(target)) return undefined;
  const identifier = normalizedIdentifier(target);
  if (!identifier) return undefined;
  const label = textContent(anchor).trim() || identifier;
  return {
    identifier: bounded(context, identifier),
    label: bounded(context, label),
    type: "footnoteReference",
  };
}

function phrasingFromElement(
  element: Element,
  path: string,
  context: Context,
  insideLink: boolean,
): ReaderV2PhrasingNode[] {
  const children = inlineContent(element, path, context, insideLink);
  const anchor = sourceAnchor(element, context);
  return anchor ? [{ type: "anchor", anchor, children }] : children;
}

function inlineContent(
  element: Element,
  path: string,
  context: Context,
  insideLink: boolean,
): ReaderV2PhrasingNode[] {
  const reference = footnoteReference(element, context);
  if (reference) return [reference];
  if (element.tagName === "br") return [{ type: "break" }];
  if (element.tagName === "code")
    return [
      { type: "inlineCode", value: bounded(context, textContent(element)) },
    ];
  if (element.tagName === "img") {
    const image = imageFromElement(element, path, context);
    if (image) return [image];
    const alt = propertyString(element, "alt")?.trim();
    const source = safeUrl(
      propertyString(element, "src") ?? "",
      context.baseUri,
      "image",
    );
    return !source && alt
      ? [{ type: "text", value: bounded(context, alt) }]
      : [];
  }
  if (
    element.tagName === "math" ||
    ((hasClass(element, "math") || hasClass(element, "katex")) &&
      !hasClass(element, "display") &&
      !hasClass(element, "katex-display"))
  ) {
    const math = mathFromElement(element, false, context);
    return math ? [math] : [];
  }
  if (element.tagName === "a") {
    if (isFootnoteBacklink(element)) return [];
    const children = phrasingFromChildren(
      element.children,
      path,
      context,
      insideLink,
    );
    if (insideLink) {
      loss(context, {
        code: "NESTED_LINK_FLATTENED",
        fallback: "children",
        sourcePath: path,
        sourceTag: element.tagName,
      });
      return children;
    }
    const rawHref = propertyString(element, "href") ?? "";
    if (!rawHref && (hasProperty(element, "id") || hasProperty(element, "name"))) return children;
    if (children.length === 0 && rawHref.startsWith("#")) return [];
    const url = safeUrl(rawHref, context.baseUri, "link");
    if (!url) {
      loss(context, {
        code: "UNSAFE_LINK_DROPPED",
        fallback: "children",
        sourcePath: path,
        sourceTag: element.tagName,
      });
      return children;
    }
    const targetAnchor = sameDocumentTargetAnchor(rawHref, context.baseUri);
    return [
      {
        children,
        ...(targetAnchor
          ? {
              targetAnchor: boundedNullable(
                context,
                targetAnchor,
              ),
            }
          : {}),
        title: boundedNullable(context, propertyString(element, "title")),
        type: "link",
        url: bounded(context, url),
      },
    ];
  }
  if (element.tagName === "abbr") {
    return [
      {
        children: phrasingFromChildren(
          element.children,
          path,
          context,
          insideLink,
        ),
        title: boundedNullable(context, propertyString(element, "title")),
        type: "abbreviation",
      },
    ];
  }
  const parentType =
    PHRASING_PARENT_TYPES[
      element.tagName as keyof typeof PHRASING_PARENT_TYPES
    ];
  if (parentType) {
    return [
      {
        children: phrasingFromChildren(
          element.children,
          path,
          context,
          insideLink,
        ),
        type: parentType,
      },
    ];
  }
  loss(context, {
    code: "UNSUPPORTED_ELEMENT",
    fallback: "children",
    sourcePath: path,
    sourceTag: element.tagName,
  });
  return phrasingFromChildren(element.children, path, context, insideLink);
}

function phrasingFromChild(
  child: RootContent,
  index: number,
  parentPath: string,
  context: Context,
  insideLink: boolean,
): ReaderV2PhrasingNode[] {
  if (isText(child)) return phrasingFromText(child.value, context);
  if (!isElement(child)) return [];
  return phrasingFromElement(
    child,
    elementPath(parentPath, child, index),
    context,
    insideLink,
  );
}

function forceInlinePhrasing(nodes: ReaderV2PhrasingNode[]): ReaderV2PhrasingNode[] {
  return nodes.map((node) => {
    if (node.type === "math" && node.display) {
      return { ...node, display: false };
    }
    if ("children" in node && Array.isArray(node.children)) {
      return { ...node, children: forceInlinePhrasing(node.children) } as ReaderV2PhrasingNode;
    }
    return node;
  });
}

function phrasingFromChildren(
  children: RootContent[],
  parentPath: string,
  context: Context,
  insideLink = false,
  allowTopLevelDisplayMath = false,
) {
  const compact = compactPhrasing(
    children.flatMap((child, index) =>
      phrasingFromChild(child, index, parentPath, context, insideLink),
    ),
    false,
  );
  return allowTopLevelDisplayMath ? compact : forceInlinePhrasing(compact);
}

/** KaTeX and Pandoc mark display math with a class: <span class="katex-display">, <span class="math display">. */
function isDisplayMathElement(element: Element) {
  return (hasClass(element, "math") && hasClass(element, "display")) || hasClass(element, "katex-display");
}

/** Pandoc writes display math as <p><span class="math display">TeX</span></p>: the formula is a block, and the paragraph splits around it. */
function flowFromParagraph(element: Element, path: string, context: Context): ReaderV2FlowNode[] {
  if (!element.children.some((child) => isElement(child) && isDisplayMathElement(child)))
    return flowFromParagraphPhrasing(phrasingFromChildren(element.children, path, context, false, true), context);
  const result: ReaderV2FlowNode[] = [];
  let pending: ReaderV2PhrasingNode[] = [];
  const flush = () => {
    const phrasing = compactPhrasing(pending, true);
    if (phrasing.length) result.push(...flowFromParagraphPhrasing(phrasing, context));
    pending = [];
  };
  element.children.forEach((child, index) => {
    const math = isElement(child) && isDisplayMathElement(child) ? mathFromElement(child, true, context) : undefined;
    if (math) {
      flush();
      result.push(math);
      return;
    }
    pending.push(...phrasingFromChild(child, index, path, context, false));
  });
  flush();
  return result;
}

/** All of a document's inline images together stay under this, so a page of embedded figures cannot crowd out its text. */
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

function imageFromElement(
  element: Element,
  path: string,
  context: Context,
): ReaderV2Image | undefined {
  const source = propertyString(element, "src") ?? "";
  const url = /^\s*data:/iu.test(source)
    ? inlineImageUrl(source, context)
    : safeUrl(source, context.baseUri, "image");
  if (!url) {
    loss(context, {
      code: "UNSAFE_IMAGE_DROPPED",
      fallback: propertyString(element, "alt") ? "text" : "omitted",
      sourcePath: path,
      sourceTag: element.tagName,
    });
    return undefined;
  }
  const trackingRule = trackingPixelRule({
    alt: propertyString(element, "alt"),
    height: propertyString(element, "height"),
    producerEntryId: context.producerEntryId,
    producerKey: context.producerKey,
    title: propertyString(element, "title"),
    url,
    width: propertyString(element, "width"),
  });
  if (trackingRule) {
    context.rulesApplied.add(trackingRule);
    loss(context, {
      code: "TRACKING_PIXEL_DROPPED",
      fallback: "omitted",
      sourcePath: path,
      sourceTag: element.tagName,
    });
    return undefined;
  }
  const geometry = declaredImageGeometry(element, url);
  return {
    alt: bounded(context, propertyString(element, "alt") ?? ""),
    ...(geometry.dpr !== undefined ? { dpr: geometry.dpr } : {}),
    ...(geometry.intrinsic ? { height: geometry.intrinsic.height } : {}),
    ...(geometry.maxDisplayWidth !== undefined ? { maxDisplayWidth: geometry.maxDisplayWidth } : {}),
    title: boundedNullable(context, propertyString(element, "title")),
    type: "image",
    url: bounded(context, url),
    ...(geometry.intrinsic ? { width: geometry.intrinsic.width } : {}),
  };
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

function languageFromCode(element: Element) {
  const token = classNames(element).find((value: string) =>
    /^(?:lang|language|highlight-source|hljs-|brush:\s*)/u.test(value),
  );
  const fromClass = token?.replace(/^(?:lang-|language-|highlight-source-|hljs-|brush:\s*)/u, "");
  const fromData = propertyString(element, "dataLang") ?? propertyString(element, "dataLanguage");
  const lang = (fromClass || fromData || "").toLowerCase();
  return lang && lang !== "none" && lang !== "text" && lang !== "plaintext" ? lang : null;
}

function integerProperty(element: Element, name: string) {
  const parsed = Number(propertyString(element, name));
  return Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed, 1_000) : 1;
}

function tableCellFromElement(
  element: Element,
  path: string,
  context: Context,
): ReaderV2TableCell {
  const rawAlign = propertyString(element, "align")?.toLowerCase();
  const align =
    rawAlign === "left" || rawAlign === "center" || rawAlign === "right"
      ? rawAlign
      : null;
  const rawScope = propertyString(element, "scope")?.toLowerCase();
  const scope =
    element.tagName === "th" &&
    (rawScope === "col" ||
      rawScope === "colgroup" ||
      rawScope === "row" ||
      rawScope === "rowgroup")
      ? rawScope
      : null;
  return {
    align,
    children: flowFromChildren(element.children, path, context),
    colSpan: integerProperty(element, "colSpan"),
    header: element.tagName === "th",
    rowSpan: integerProperty(element, "rowSpan"),
    scope,
    type: "tableCell",
  };
}

function tableRowFromElement(
  element: Element,
  path: string,
  context: Context,
): ReaderV2TableRow {
  return {
    children: element.children.flatMap((child, index) =>
      isElement(child) && (child.tagName === "th" || child.tagName === "td")
        ? [
            tableCellFromElement(
              child,
              elementPath(path, child, index),
              context,
            ),
          ]
        : [],
    ),
    type: "tableRow",
  };
}

function tableSectionFromElement(
  element: Element,
  path: string,
  context: Context,
): ReaderV2TableSection {
  return {
    children: element.children.flatMap((child, index) =>
      isElement(child) && child.tagName === "tr"
        ? [tableRowFromElement(child, elementPath(path, child, index), context)]
        : [],
    ),
    type: "tableSection",
  };
}

function tableFromElement(
  element: Element,
  path: string,
  context: Context,
): ReaderV2FlowNode[] {
  const captionElement = element.children.find(
    (child): child is Element =>
      isElement(child) && child.tagName === "caption",
  );
  const headElement = element.children.find(
    (child): child is Element => isElement(child) && child.tagName === "thead",
  );
  const footElement = element.children.find(
    (child): child is Element => isElement(child) && child.tagName === "tfoot",
  );
  const bodyElements = element.children.filter(
    (child): child is Element => isElement(child) && child.tagName === "tbody",
  );
  const directRows = element.children.filter(
    (child): child is Element => isElement(child) && child.tagName === "tr",
  );
  const head = headElement
    ? tableSectionFromElement(headElement, `${path}/thead`, context)
    : null;
  const foot = footElement
    ? tableSectionFromElement(footElement, `${path}/tfoot`, context)
    : null;
  const bodies = bodyElements.map((body, index) =>
    tableSectionFromElement(body, `${path}/tbody[${index}]`, context),
  );
  if (directRows.length) {
    bodies.push({
      children: directRows.map((row, index) =>
        tableRowFromElement(row, `${path}/tr[${index}]`, context),
      ),
      type: "tableSection",
    });
  }
  if (head === null && foot === null && bodies.length === 0) {
    loss(context, {
      code: "EMPTY_TABLE_FLATTENED",
      fallback: "children",
      sourcePath: path,
      sourceTag: element.tagName,
    });
    return flowFromChildren(element.children, path, context);
  }
  return [
    {
      bodies,
      caption: captionElement
        ? compactPhrasing(
            phrasingFromChildren(
              captionElement.children,
              `${path}/caption`,
              context,
            ),
            true,
          )
        : [],
      foot,
      head,
      type: "table",
    },
  ];
}

function algorithmFromElement(
  element: Element,
  path: string,
  context: Context,
): ReaderV2Algorithm | undefined {
  const captionElement = element.children.find(
    (child): child is Element =>
      isElement(child) && child.tagName === "figcaption",
  );
  const lineElements = descendants(
    element,
    (candidate) =>
      candidate.tagName === "div" && hasProperty(candidate, "dataAlgorithmLine"),
  );
  const lines = lineElements.flatMap((line, index) => {
    const rawIndent = Number(propertyString(line, "dataIndent"));
    const indent =
      Number.isInteger(rawIndent) && rawIndent >= 0
        ? Math.min(rawIndent, 16)
        : 0;
    const number = boundedNullable(
      context,
      propertyString(line, "dataLine")?.trim() || null,
    );
    const children = compactPhrasing(
      phrasingFromChildren(line.children, `${path}/line[${index}]`, context),
      true,
    );
    if (children.length === 0 && number === null) return [];
    return [{ children, indent, number, type: "algorithmLine" as const }];
  });
  if (lines.length === 0) return undefined;
  const anchor = sourceAnchor(element, context);
  return {
    ...(anchor ? { anchor } : {}),
    caption: captionElement
      ? compactPhrasing(
          phrasingFromChildren(
            captionElement.children,
            `${path}/figcaption`,
            context,
          ),
          true,
        )
      : [],
    children: lines,
    type: "algorithm",
  };
}

function codeFromPre(
  element: Element,
  context: Context,
  extra?: { anchor?: string; caption?: ReaderV2PhrasingNode[] },
): ReaderV2Code {
  const code = element.children.find(
    (child): child is Element => isElement(child) && child.tagName === "code",
  );
  const meta = boundedNullable(context, propertyString(element, "dataMeta")?.trim() || null);
  return {
    ...(extra?.anchor ? { anchor: extra.anchor } : {}),
    ...(extra?.caption?.length ? { caption: extra.caption } : {}),
    lang: boundedNullable(context, (code && languageFromCode(code)) ?? languageFromCode(element)),
    meta,
    type: "code",
    value: bounded(context, codeText(code ?? element).replace(/\n$/u, "")),
  };
}

function descriptionListFromElement(
  element: Element,
  path: string,
  context: Context,
): ReaderV2DescriptionList | undefined {
  const entries: (ReaderV2DescriptionDetails | ReaderV2DescriptionTerm)[] = [];
  const visitItem = (item: Element, itemPath: string) => {
    if (item.tagName === "dt") {
      const anchor = sourceAnchor(item, context, true);
      const children = compactPhrasing(phrasingFromChildren(item.children, itemPath, context), true);
      if (!children.length && !anchor) return;
      entries.push({
        ...(anchor ? { anchor } : {}),
        children,
        type: "descriptionTerm",
      });
    } else if (item.tagName === "dd") {
      const anchor = sourceAnchor(item, context);
      const children = flowFromChildren(item.children, itemPath, context);
      if (!children.length && !anchor) return;
      entries.push({
        ...(anchor ? { anchor } : {}),
        children,
        type: "descriptionDetails",
      });
    }
  };
  element.children.forEach((child, index) => {
    if (!isElement(child)) return;
    const childPath = elementPath(path, child, index);
    // HTML5 allows <div> wrappers around <dt>/<dd> groups inside <dl>.
    if (child.tagName === "div") {
      child.children.forEach((grand, grandIndex) => {
        if (isElement(grand)) visitItem(grand, elementPath(childPath, grand, grandIndex));
      });
      return;
    }
    visitItem(child, childPath);
  });
  if (!entries.length) return undefined;
  const anchor = sourceAnchor(element, context);
  const rawVariant = propertyString(element, "dataVariant")?.trim().toLowerCase();
  const variant = rawVariant === "metadata" ? ("metadata" as const) : undefined;
  if (variant) context.outputBudget.consumeString(variant);
  return {
    ...(anchor ? { anchor } : {}),
    children: entries,
    type: "descriptionList",
    ...(variant ? { variant } : {}),
  };
}

function figureFromElement(
  element: Element,
  path: string,
  context: Context,
): ReaderV2FlowNode[] {
  if (hasProperty(element, "dataReaderAlgorithm")) {
    const algorithm = algorithmFromElement(element, path, context);
    if (algorithm) return [algorithm];
  }
  const captionElement = element.children.find(
    (child): child is Element =>
      isElement(child) && child.tagName === "figcaption",
  );
  const creditElement = descendants(
    element,
    (child) => hasClass(child, "credit") || hasClass(child, "source"),
  )[0];
  const imageElements = descendants(
    element,
    (child) => child.tagName === "img",
  );
  const imageMappings = imageElements.map((image, index) => ({
    element: image,
    mapped: imageFromElement(image, `${path}/img[${index}]`, context),
  }));
  const media = imageMappings.flatMap(({ mapped }) =>
    mapped ? [mapped] : [],
  );
  if (!media.length) {
    const preElements = descendants(element, (child) => child.tagName === "pre");
    const tableElements = descendants(element, (child) => child.tagName === "table");
    const caption = captionElement
      ? compactPhrasing(
          phrasingFromChildren(
            creditElement
              ? childrenWithoutElement(captionElement.children, creditElement)
              : captionElement.children,
            `${path}/figcaption`,
            context,
          ),
          true,
        )
      : [];
    if (preElements.length === 1 && tableElements.length === 0) {
      const pre = preElements[0]!;
      const wrapperAnchor = descendants(
        element,
        (child) => child.tagName === "div" && sourceAnchor(child, context) !== undefined,
      )[0];
      const anchor =
        sourceAnchor(element, context) ??
        sourceAnchor(pre, context) ??
        (wrapperAnchor ? sourceAnchor(wrapperAnchor, context) : undefined);
      const codeNode = codeFromPre(pre, context, { anchor, caption });
      const excluded = new Set<Element>([
        pre,
        ...(captionElement ? [captionElement] : []),
      ]);
      const stripExcluded = (candidate: ElementContent): ElementContent | undefined => {
        if (!isElement(candidate)) return candidate;
        if (excluded.has(candidate)) return undefined;
        const children = candidate.children.flatMap((child) => {
          const remaining = stripExcluded(child);
          return remaining ? [remaining] : [];
        });
        if (candidate.children.length > 0 && children.length === 0) return undefined;
        return { ...candidate, children };
      };
      const leftovers = element.children.flatMap((child) => {
        const remaining = stripExcluded(child);
        return remaining ? [remaining] : [];
      });
      const extraFlow = flowFromChildren(leftovers, `${path}/content`, context);
      return [codeNode, ...extraFlow];
    }
    if (tableElements.length === 1 && preElements.length === 0) {
      const tableNodes = tableFromElement(tableElements[0]!, `${path}/table[0]`, context);
      if (tableNodes.length === 1 && tableNodes[0]!.type === "table" && tableNodes[0]!.caption.length === 0 && caption.length) {
        tableNodes[0]!.caption = caption;
      }
      if (tableNodes.length) return tableNodes;
    }
    loss(context, {
      code: "FIGURE_WITHOUT_SUPPORTED_MEDIA",
      fallback: "children",
      sourcePath: path,
      sourceTag: element.tagName,
    });
    return flowFromChildren(element.children, path, context);
  }
  const fallbackImageElements = new Set(
    imageMappings.flatMap(({ element: image, mapped }) => {
      if (mapped || !propertyString(image, "alt")?.trim()) return [];
      const source = safeUrl(
        propertyString(image, "src") ?? "",
        context.baseUri,
        "image",
      );
      return source ? [] : [image];
    }),
  );
  const representedElements = new Set<Element>([
    ...imageElements.filter((image) => !fallbackImageElements.has(image)),
    ...(captionElement ? [captionElement] : []),
    ...(creditElement ? [creditElement] : []),
  ]);
  const figureNode: ReaderV2Figure = {
    caption: captionElement
      ? compactPhrasing(
          phrasingFromChildren(
            creditElement
              ? childrenWithoutElement(captionElement.children, creditElement)
              : captionElement.children,
            `${path}/figcaption`,
            context,
          ),
          true,
        )
      : [],
    credit: creditElement
      ? compactPhrasing(
          phrasingFromChildren(
            creditElement.children,
            `${path}/credit`,
            context,
          ),
          true,
        )
      : [],
    media,
    type: "figure",
  };
  const isRepresented = (candidate: Element) =>
    representedElements.has(candidate) ||
    candidate.tagName === "figcaption" ||
    hasClass(candidate, "credit") ||
    hasClass(candidate, "source");
  const stripRepresentedContent = (
    candidate: ElementContent,
  ): ElementContent | undefined => {
    if (!isElement(candidate)) return candidate;
    if (isRepresented(candidate)) return undefined;
    const children = candidate.children.flatMap((child) => {
      const remaining = stripRepresentedContent(child);
      return remaining ? [remaining] : [];
    });
    if (candidate.children.length > 0 && children.length === 0)
      return undefined;
    return { ...candidate, children };
  };
  const children: ReaderV2FlowNode[] = [];
  let figureInserted = false;
  let flattenedContent = false;
  element.children.forEach((child, index) => {
    const represented =
      isElement(child) &&
      (isRepresented(child) ||
        descendants(child, (candidate) => isRepresented(candidate)).length > 0);
    if (represented && !figureInserted) {
      children.push(figureNode);
      figureInserted = true;
    }
    const remaining = stripRepresentedContent(child);
    if (!remaining) return;
    const flow = flowFromChildren(
      [remaining],
      `${path}/content[${index}]`,
      context,
    );
    if (flow.length) {
      flattenedContent = true;
      children.push(...flow);
    }
  });
  if (!figureInserted) children.push(figureNode);
  if (flattenedContent) {
    loss(context, {
      code: "FIGURE_CONTENT_FLATTENED",
      fallback: "children",
      sourcePath: path,
      sourceTag: element.tagName,
    });
  }
  return children;
}

function childrenWithoutElement(
  children: Element["children"],
  excluded: Element,
): Element["children"] {
  return children.flatMap((child): Element["children"] => {
    if (!isElement(child)) return [child];
    if (child === excluded) return [];
    return [
      { ...child, children: childrenWithoutElement(child.children, excluded) },
    ];
  });
}

function footnoteDefinitionsFromSection(
  element: Element,
  path: string,
  context: Context,
): ReaderV2FootnoteDefinition[] {
  const items = descendants(
    element,
    (candidate) =>
      candidate.tagName === "li" &&
      normalizedIdentifier(propertyString(candidate, "id")) !== undefined,
  );
  return items.flatMap((item, index) => {
    const identifier = normalizedIdentifier(propertyString(item, "id"));
    if (!identifier) return [];
    const children = flowFromChildren(
      item.children,
      `${path}/li[${index}]`,
      context,
    );
    return [
      {
        children,
        identifier: bounded(context, identifier),
        label: bounded(context, identifier),
        type: "footnoteDefinition",
      },
    ];
  });
}

/** A blockquote marked data-callout (the extractors' copy of a page's asides and admonitions) is a callout; a kind outside the vocabulary is a plain note. */
function calloutKind(element: Element): ReaderV2CalloutKind | undefined {
  if (!hasProperty(element, "dataCallout")) return undefined;
  const value = propertyString(element, "dataCallout")?.trim().toLowerCase();
  return READER_V2_CALLOUT_KINDS.find((kind) => kind === value) ?? "note";
}

function isFootnoteSection(element: Element) {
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

function flowFromElement(
  element: Element,
  path: string,
  context: Context,
): MappedFlow {
  if (/^h[1-6]$/u.test(element.tagName)) {
    const anchor = sourceAnchor(element, context, true);
    return {
      ...(anchor ? { anchor } : {}),
      children: compactPhrasing(
        phrasingFromChildren(element.children, path, context),
        true,
      ),
      depth: Number(element.tagName.slice(1)) as 1 | 2 | 3 | 4 | 5 | 6,
      type: "heading",
    };
  }
  if (isFootnoteSection(element)) {
    const definitions = footnoteDefinitionsFromSection(element, path, context);
    if (definitions.length) return definitions;
  }
  const delimitedDisplayMath =
    element.tagName === "p" || BLOCK_TAGS.has(element.tagName)
      ? displayMathFromDelimitedText(textContent(element), context)
      : undefined;
  if (delimitedDisplayMath) return delimitedDisplayMath;
  if (element.tagName === "p") return flowFromParagraph(element, path, context);
  if (element.tagName === "blockquote") {
    const callout = calloutKind(element);
    return {
      ...(callout ? { callout } : {}),
      children: flowFromChildren(element.children, path, context),
      type: "blockquote",
    };
  }
  if (element.tagName === "section") {
    const anchor = sourceAnchor(element, context, true);
    return {
      ...(anchor ? { anchor } : {}),
      children: flowFromChildren(element.children, path, context),
      type: "section",
    };
  }
  if (element.tagName === "ul" || element.tagName === "ol") {
    const items = element.children.flatMap((child, index) =>
      isElement(child) && child.tagName === "li"
        ? [
            {
              anchor: sourceAnchor(child, context),
              children: flowFromChildren(
                child.children,
                elementPath(path, child, index),
                context,
              ),
              spread: false,
              type: "listItem" as const,
            },
          ]
        : [],
    );
    return {
      children: items,
      ordered: element.tagName === "ol",
      spread: false,
      start:
        element.tagName === "ol"
          ? Number(propertyString(element, "start")) || null
          : null,
      type: "list",
    };
  }
  // Some sites (fasterthanli.me, a few highlighters) emit multi-line <code>
  // without a <pre>; a newline inside code that is not in running text is a block.
  if (element.tagName === "code" && isStandaloneBlockCode(element)) {
    return {
      lang: boundedNullable(context, languageFromCode(element)),
      meta: null,
      type: "code",
      value: bounded(context, codeText(element).replace(/\n$/u, "")),
    };
  }
  // Readability leaves <p> inside <font>/<span> on hand-written pages, and LaTeXML wraps
  // scaled <table> elements in <span>; an inline container holding flow nodes is flow.
  if (
    INLINE_CONTAINER_TAGS.has(element.tagName) &&
    containsFlowElement(element)
  ) {
    return flowFromChildren(element.children, path, context);
  }
  if (element.tagName === "pre") {
    return codeFromPre(element, context);
  }
  if (element.tagName === "dl") {
    const list = descriptionListFromElement(element, path, context);
    return list ?? [];
  }
  if (element.tagName === "figure")
    return figureFromElement(element, path, context);
  if (element.tagName === "table")
    return tableFromElement(element, path, context);
  if (element.tagName === "hr") return { type: "thematicBreak" };
  if (
    isDisplayMathElement(element) ||
    (element.tagName === "math" && propertyString(element, "display") === "block")
  ) {
    return mathFromElement(element, true, context);
  }
  if (BLOCK_TAGS.has(element.tagName)) {
    loss(context, {
      code: "UNSUPPORTED_ELEMENT",
      fallback: "children",
      sourcePath: path,
      sourceTag: element.tagName,
    });
    return flowFromChildren(element.children, path, context);
  }
  return undefined;
}

function containsFlowElement(element: Element): boolean {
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
function isStandaloneBlockCode(element: Element) {
  return textContent(element).trim().includes("\n");
}

function flowFromChildren(
  children: RootContent[],
  parentPath: string,
  context: Context,
) {
  const result: ReaderV2FlowNode[] = [];
  let pending: ReaderV2PhrasingNode[] = [];
  const flush = () => {
    const children = compactPhrasing(pending, true);
    if (children.length)
      result.push(...flowFromParagraphPhrasing(children, context));
    pending = [];
  };
  children.forEach((child, index) => {
    if (isText(child)) {
      const delimitedDisplayMath = displayMathFromDelimitedText(
        child.value,
        context,
      );
      if (delimitedDisplayMath) {
        flush();
        result.push(...delimitedDisplayMath);
        return;
      }
      pending.push(...phrasingFromText(child.value, context));
      return;
    }
    if (!isElement(child)) return;
    const path = elementPath(parentPath, child, index);
    const flow = flowFromElement(child, path, context);
    if (flow !== undefined) {
      flush();
      const nodes = Array.isArray(flow) ? flow : [flow];
      // Figures can dissolve into several code and caption blocks. Keep their one shared target.
      const anchor =
        child.tagName === "section" ||
        /^h[1-6]$/u.test(child.tagName) ||
        (nodes.length === 1 &&
          (nodes[0]?.type === "algorithm" ||
            (nodes[0]?.type === "code" && Boolean(nodes[0].anchor)) ||
            (nodes[0]?.type === "descriptionList" && Boolean(nodes[0].anchor))))
          ? undefined
          : sourceAnchor(child, context);
      if (anchor && nodes.length) result.push({ type: "section", anchor, children: nodes });
      else result.push(...nodes);
      return;
    }
    pending.push(...phrasingFromElement(child, path, context, false));
  });
  flush();
  return result;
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

export function readerDocumentV2FromHtml(input: {
  baseUri?: string;
  html: string;
  maxDepth: number;
  maxNodes: number;
  maxOutputBytes: number;
  outputBudgetErrorCode: string;
  producerEntryId?: string;
  producerKey?: string;
  title?: string;
}) {
  if (!htmlStructureWithinBudget(input.html, input.maxDepth, input.maxNodes))
    throw new Error(input.outputBudgetErrorCode);
  const processor = unified()
    .use(rehypeParse, { fragment: true })
    .use(rehypeSanitize, sanitizerSchema);
  const parsed = processor.parse(input.html) as Root;
  const context: Context = {
    baseUri: input.baseUri,
    referencedAnchors: new Set(),
    footnoteTargets: new Set(),
    inlineImageCharacters: 0,
    losses: [],
    outputBudget: new Utf8Budget(
      input.maxOutputBytes,
      input.outputBudgetErrorCode,
    ),
    producerEntryId: input.producerEntryId,
    producerKey: input.producerKey ?? "generic",
    rulesApplied: new Set(),
  };
  const hasImages = auditTree(parsed, input.maxDepth, input.maxNodes, context);
  preserveAuthoredImageDisplayWidths(parsed, hasImages);
  const sanitized = processor.runSync(parsed) as Root;
  const children = flowFromChildren(sanitized.children, "root", context);
  const duplicateTitleLoss = removeLeadingDuplicateTitle(children, input.title);
  if (duplicateTitleLoss) loss(context, duplicateTitleLoss);
  const document: ReaderDocumentV2 = {
    children,
    losses: context.losses,
    type: "root",
  };
  const result = readerDocumentV2Schema.safeParse(document);
  if (!result.success) throw new Error("SOURCE_SAFE_REPRESENTATION_MISSING");
  return {
    document: result.data,
    rulesApplied: [
      `generic.${SANITIZER_SCHEMA_ID}`,
      "generic.hast-to-reader-v2",
      ...(duplicateTitleLoss ? ["generic.remove-duplicate-page-title"] : []),
      ...context.rulesApplied,
    ],
  };
}

export function readerDocumentV2FromText(
  value: string,
  input: { maxOutputBytes: number; outputBudgetErrorCode: string },
): ReaderDocumentV2 {
  const outputBudget = new Utf8Budget(
    input.maxOutputBytes,
    input.outputBudgetErrorCode,
  );
  return {
    children: value
      ? [
          {
            children: [
              { type: "text", value: outputBudget.consumeString(value) },
            ],
            type: "paragraph",
          },
        ]
      : [],
    losses: [],
    type: "root",
  };
}
