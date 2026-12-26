import { sha256Hex } from "./sha256";

import { toString } from "mdast-util-to-string";
import { normalizeIdentifier } from "micromark-util-normalize-identifier";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { resolveDeferredImageSources } from "./deferred-image-sources";
import { linkEmbeddedMedia } from "./embedded-media";
import type { ContentRepresentation, NormalizationProblem, Sha256Identity } from "./model";
import {
  htmlStructureWithinBudget,
  jsonByteLengthWithin,
  transformInputByteLimit,
  Utf8Budget,
  utf8ByteLength,
} from "./output-budget";
import type { Element, ElementContent, Properties, Root } from "hast";
import rehypeParse from "rehype-parse";
import { type ContentDocument, DOCUMENT_SCHEMA, writeMarkdown, writePlainText } from "@read/content";
import { contentFromHtml, contentFromText, contentFromTree } from "./content-html";
import type { HtmlInput } from "./html-source";
import { convertRfcPlainText, isPlainTextRfc } from "./platforms/web/docs/rfc";
import { normalizeSyntaxHighlightingHtml } from "./syntax-highlight-html";

type MdNode = {
  align?: Array<"center" | "left" | "right" | null>;
  alt?: string;
  checked?: boolean | null;
  children?: MdNode[];
  depth?: number;
  identifier?: string;
  lang?: string | null;
  meta?: string | null;
  ordered?: boolean | null;
  spread?: boolean;
  start?: number | null;
  title?: string | null;
  type: string;
  url?: string;
  value?: string;
};

type MarkdownDefinition = {
  title: string | null;
  url: string;
};

type ProtectedTexDelimiters = {
  content: string;
  tokens: ReadonlyMap<string, string>;
};

export type MarkdownRepresentationInput = {
  sourceId?: string;
  kind?: "rss" | "atom";
  raw?: string;
  extent?: ContentDocument["meta"]["extent"];
  artifact?: boolean;
  showNotes?: boolean;
  mediaKind?: "audio" | "video";
  durationSec?: number;
  baseUri?: string;
  content: string;
  maxDepth: number;
  maxNodes: number;
  maxOutputBytes: number;
  outputBudgetErrorCode: string;
  /** Bind a bare leading H1 as the document title without discarding its node. */
  extractLeadingTitle?: boolean;
};

/** Phrasing a title heading may hold; a linked or illustrated heading is content, not a bare title. */
const TITLE_PHRASING_TYPES = new Set(["delete", "emphasis", "inlineCode", "strong", "text"]);

function isPlainPhrasing(nodes: readonly MdNode[]): boolean {
  return nodes.every((node) => TITLE_PHRASING_TYPES.has(node.type) && isPlainPhrasing(node.children ?? []));
}

/** The leading `# H1` of a Markdown document when it is a bare title (no link, image or HTML). */
function leadingTitleHeading(root: MdNode): MdNode | undefined {
  const first = root.children?.[0];
  if (first?.type !== "heading" || first.depth !== 1) return undefined;
  const children = first.children ?? [];
  if (children.length === 0 || !isPlainPhrasing(children)) return undefined;
  return toString(first as never).trim() ? first : undefined;
}

/** Tags whose drop loses something the page showed: a player, a demo, a plugin. */
const EMBED_LOSS_TAGS = new Set(["audio", "embed", "iframe", "object", "video"]);
export function sha256Identity(value: string | Uint8Array): Sha256Identity {
  return `sha256:${sha256Hex(value)}`;
}

function markdownDefinitions(root: MdNode, maxDepth: number, maxNodes: number) {
  const definitions = new Map<string, MarkdownDefinition>();
  let count = 0;
  const visit = (node: MdNode, depth: number) => {
    count += 1;
    if (count > maxNodes || depth > maxDepth) throw new Error("SOURCE_REPRESENTATION_BUDGET_EXCEEDED");
    if (node.type === "definition" && node.identifier && node.url) {
      const identifier = normalizeIdentifier(node.identifier);
      if (!definitions.has(identifier)) {
        definitions.set(identifier, { title: node.title ?? null, url: node.url });
      }
    }
    for (const child of node.children ?? []) visit(child, depth + 1);
  };
  visit(root, 0);
  return definitions;
}

function isEscapedAt(value: string, index: number) {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && value[cursor] === "\\"; cursor -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function usedPrivateCodePoints(value: string) {
  const used = new Set<number>();
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && codePoint >= 0xe000 && codePoint <= 0xf8ff) used.add(codePoint);
  }
  return used;
}

function protectTexDelimiters(content: string): ProtectedTexDelimiters {
  const delimiters = ["\\(", "\\)", "\\[", "\\]"] as const;
  const usedCodePoints = usedPrivateCodePoints(content);
  let tokens: string[] | undefined;
  for (let base = 0xe000; base <= 0xf8f9; base += delimiters.length + 2) {
    const candidate = Array.from(
      { length: delimiters.length + 2 },
      (_value, index) => String.fromCodePoint(base + index),
    );
    if (candidate.every((_token, index) => !usedCodePoints.has(base + index))) {
      tokens = candidate;
      break;
    }
  }
  if (!tokens) throw new Error("SOURCE_SAFE_REPRESENTATION_MISSING");
  const originalsByToken = new Map<string, string>();
  let expressionIndex = 0;
  const contentWithProtectedExpressions = replaceTexExpressions(content, (expression) => {
    const token = `${tokens![0]}${expressionIndex.toString(36)}${tokens![1]}`;
    expressionIndex += 1;
    originalsByToken.set(token, expression);
    return token;
  });
  const protectedByDelimiter = new Map(delimiters.map((delimiter, index) => [delimiter, tokens![index + 2]!]));
  for (const [delimiter, token] of protectedByDelimiter) originalsByToken.set(token, delimiter);
  let protectedContent = "";
  for (let index = 0; index < contentWithProtectedExpressions.length; index += 1) {
    const delimiter = contentWithProtectedExpressions.slice(index, index + 2) as (typeof delimiters)[number];
    const token = protectedByDelimiter.get(delimiter);
    if (token && !isEscapedAt(contentWithProtectedExpressions, index)) {
      protectedContent += token;
      index += 1;
    } else {
      protectedContent += contentWithProtectedExpressions[index];
    }
  }
  return { content: protectedContent, tokens: originalsByToken };
}

function restoreTexDelimiters(root: MdNode, tokens: ReadonlyMap<string, string>) {
  const restore = (value: string) => {
    let restored = value;
    for (const [token, delimiter] of tokens) restored = restored.replaceAll(token, delimiter);
    return restored;
  };
  const visit = (node: MdNode) => {
    for (const key of ["alt", "identifier", "title", "url", "value"] as const) {
      if (typeof node[key] === "string") node[key] = restore(node[key]);
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
}

function replaceTexExpressions(value: string, replacement: (expression: string) => string) {
  let cursor = 0;
  let result = "";
  for (let index = 0; index < value.length - 1;) {
    const opening = value.slice(index, index + 2);
    if ((opening !== "\\(" && opening !== "\\[") || isEscapedAt(value, index)) {
      index += 1;
      continue;
    }
    const closing = opening === "\\(" ? "\\)" : "\\]";
    let closingIndex = value.indexOf(closing, index + opening.length);
    while (closingIndex >= 0 && isEscapedAt(value, closingIndex)) {
      closingIndex = value.indexOf(closing, closingIndex + closing.length);
    }
    if (closingIndex < 0) {
      index += opening.length;
      continue;
    }
    const end = closingIndex + closing.length;
    result += value.slice(cursor, index);
    result += replacement(value.slice(index, end));
    cursor = end;
    index = end;
  }
  return result + value.slice(cursor);
}

type Limits = Pick<MarkdownRepresentationInput, "maxDepth" | "maxNodes" | "maxOutputBytes" | "outputBudgetErrorCode">;

/** Lower parser nodes into the shared source vocabulary, without emitting or
 * reparsing markup. Only a raw HTML fragment enters the HTML parser. */
function markdownTree(tree: MdNode, definitions: Map<string, MarkdownDefinition>, input: Limits): Root {
  const text = (value: string): ElementContent => ({ type: "text", value });
  const element = (tagName: string, children: ElementContent[] = [], properties: Properties = {}): Element =>
    ({ type: "element", tagName, properties, children });
  const budget = new Utf8Budget(input.maxOutputBytes, input.outputBudgetErrorCode);
  const parser = unified().use(rehypeParse, { fragment: true });
  const children = (node: MdNode) => (node.children ?? []).flatMap(visit);
  function visit(node: MdNode): ElementContent[] {
    const value = budget.consumeString(node.value ?? "");
    switch (node.type) {
      case "definition": return [];
      case "heading": return [element("h" + node.depth, children(node))];
      case "text": return [text(value)];
      case "break": return [element("br")];
      case "paragraph": return [element("p", children(node))];
      case "delete": return [element("del", children(node))];
      case "emphasis": return [element("em", children(node))];
      case "strong": return [element("strong", children(node))];
      case "thematicBreak": return [element("hr")];
      case "inlineCode": return [element("code", [text(value)])];
      case "code": return [element("pre", [element("code", [text(value)])], {
        ...(node.lang ? { dataLanguage: node.lang } : {}), ...(node.meta ? { dataMeta: node.meta } : {}),
      })];
      case "link": case "image": case "linkReference": case "imageReference": {
        const ref = node.identifier ? definitions.get(normalizeIdentifier(node.identifier)) : node;
        const url = budget.consumeString(ref?.url ?? "");
        const title = ref?.title ? { title: budget.consumeString(ref.title) } : {};
        if (node.type === "link" || node.type === "linkReference") {
          return url ? [element("a", children(node), { ...title, href: url })] : children(node);
        }
        return [element("img", [], { ...title, src: url, alt: node.alt ?? "" })];
      }
      case "footnoteReference": {
        const name = node.identifier ?? "note";
        return [element("a", [text(name)], { role: "doc-noteref", href: "#fn-" + encodeURIComponent(name) })];
      }
      case "footnoteDefinition": return [
        element("section", [element("ol", [element("li", children(node), { id: "fn-" + node.identifier })])], { role: "doc-endnotes" }),
      ];
      case "blockquote": {
        const body = children(node);
        const p = body[0];
        const lead = p?.type === "element" && p.tagName === "p" ? p.children[0] : undefined;
        const alert = lead?.type === "text" && /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/iu.exec(lead.value);
        if (alert && lead?.type === "text") {
          lead.value = lead.value.slice(alert[0].length);
          return [element("blockquote", body, { dataCallout: alert[1]!.toLowerCase() })];
        }
        return [element("blockquote", body)];
      }
      case "list": return [element(node.ordered ? "ol" : "ul", children(node), node.start != null ? { start: node.start } : {})];
      case "listItem": return [element("li", children(node), node.checked != null ? { dataChecked: String(node.checked) } : {})];
      case "table": {
        const rows = (node.children ?? []).map((row, y) => element("tr", (row.children ?? []).map((cell, x) => {
          const align = node.align?.[x];
          return element(y === 0 ? "th" : "td", children(cell), align ? { align } : {});
        })));
        return [element("table", [element("thead", rows.slice(0, 1)), element("tbody", rows.slice(1))])];
      }
      case "html": {
        if (!htmlStructureWithinBudget(value, input.maxDepth, input.maxNodes)) throw new Error(input.outputBudgetErrorCode);
        const fragment = parser.parse(value) as Root;
        return fragment.children.filter((n): n is ElementContent => n.type !== "doctype");
      }
      default: return node.children ? children(node) : value ? [text(value)] : [];
    }
  }
  return { type: "root", children: children(tree) };
}

export function createMarkdownRepresentations(input: MarkdownRepresentationInput) {
  if (utf8ByteLength(input.content) > transformInputByteLimit(input.maxOutputBytes)) throw new Error(input.outputBudgetErrorCode);
  const rfc = isPlainTextRfc(input.content) ? convertRfcPlainText(input.content) : undefined;
  let title = rfc?.title;
  let root: Root | undefined;
  if (!rfc) {
    const protectedTex = protectTexDelimiters(input.content);
    const parsed = unified().use(remarkParse).use(remarkGfm).parse(protectedTex.content) as MdNode;
    restoreTexDelimiters(parsed, protectedTex.tokens);
    const definitions = markdownDefinitions(parsed, input.maxDepth, input.maxNodes);
    const heading = input.extractLeadingTitle ? leadingTitleHeading(parsed) : undefined;
    if (heading) title = toString(heading as never).replace(/\s+/gu, " ").trim();
    root = markdownTree(parsed, definitions, input);
  }
  const result = contentFromTree({
    ...input, html: rfc?.html ?? "", raw: input.raw ?? input.content, title, kind: input.kind ?? (rfc ? "plain" : "markdown"),
    profile: rfc ? "technical" : "generic", extent: input.extent ?? "full", coverage: "full",
  }, root);
  const projected = createRepresentationsFromContent({
    ...input, document: result.document, title: title ?? "",
    rulesApplied: ["generic.safe-url-policy", rfc ? "rfc.plaintext-to-content@1" : "markdown.to-content@1",
      ...result.rulesApplied, ...(title ? ["markdown.bind-leading-title@1"] : [])],
  });
  return { ...projected, ...(title ? { title } : {}) };
}
/** The warning that the reader shows nothing for a player, demo or plugin of the source. */
export function embeddedContentOmitted(): NormalizationProblem {
  return { code: "SOURCE_EMBEDDED_CONTENT_OMITTED", recoverBy: "none", scope: "representation", severity: "warning" };
}

function embedProblems(doc: ContentDocument): NormalizationProblem[] {
  const omitted = doc.diagnostics.some((d) => d.code === "ACTIVE_CONTENT_DROPPED" && EMBED_LOSS_TAGS.has(d.detail.split(".")[0]!));
  return omitted ? [embeddedContentOmitted()] : [];
}

/** Enforce the total wire budget across all three outputs from one immutable revision. */
export function createRepresentationsFromContent(input: {
  document: ContentDocument;
  maxOutputBytes: number;
  outputBudgetErrorCode: string;
  rulesApplied: string[];
  title: string;
}) {
  const representationBudget = new Utf8Budget(input.maxOutputBytes, input.outputBudgetErrorCode);
  representationBudget.consumeBytes(5);
  const representations: ContentRepresentation[] = [];
  const appendRepresentation = (
    content: string,
    purpose: ContentRepresentation["purpose"],
    schema: ContentRepresentation["schema"],
  ) => {
    const representation: ContentRepresentation = {
      content,
      contentIdentity: sha256Identity(content),
      purpose,
      schema,
    };
    representationBudget.consumeJson(representation);
    representations.push(representation);
  };

  jsonByteLengthWithin(input.document, representationBudget.remainingBytes, input.outputBudgetErrorCode);
  const payload = JSON.stringify(input.document);
  appendRepresentation(payload, "reader", DOCUMENT_SCHEMA);

  const agentContent = writeMarkdown(input.document, input.title ? { title: input.title } : {}).text;
  if (utf8ByteLength(agentContent) > representationBudget.remainingBytes) {
    throw new Error(input.outputBudgetErrorCode);
  }
  appendRepresentation(agentContent, "agent", "agent.gfm.v1");

  const selectionContent = writePlainText(input.document).text;
  if (utf8ByteLength(selectionContent) > representationBudget.remainingBytes) {
    throw new Error(input.outputBudgetErrorCode);
  }
  appendRepresentation(selectionContent, "selection", "selection.text.v1");

  return {
    document: input.document,
    problems: embedProblems(input.document),
    representations,
    rulesApplied: [...input.rulesApplied, "generic.content-document@1"],
  };
}

export function createRepresentations(input: Omit<HtmlInput, "html"> & {
  baseUri?: string;
  content: string;
  mediaType: string;
  producerKey: string;
  producerEntryId?: string;
  title: string;
  maxDepth: number;
  maxNodes: number;
  maxOutputBytes: number;
  outputBudgetErrorCode: string;
}) {
  if (utf8ByteLength(input.content) > transformInputByteLimit(input.maxOutputBytes)) throw new Error(input.outputBudgetErrorCode);
  if (
    input.mediaType !== "text/plain" &&
    !htmlStructureWithinBudget(input.content, input.maxDepth, input.maxNodes)
  )
    throw new Error(input.outputBudgetErrorCode);

  const rulesApplied = ["generic.drop-active-content", "generic.safe-url-policy"];
  const linkedMedia = input.mediaType === "text/plain"
    ? undefined
    : linkEmbeddedMedia(input.content, input.baseUri);
  if (linkedMedia?.images) rulesApplied.push("generic.image-objects@1");
  if (linkedMedia?.linked) rulesApplied.push("generic.embedded-media-links@1");
  if (linkedMedia?.removed) rulesApplied.push("generic.drop-widget-frames@1");

  const resolvedImages = linkedMedia === undefined
    ? undefined
    : resolveDeferredImageSources(linkedMedia.html, input.baseUri);
  if (resolvedImages?.replacements) rulesApplied.push("generic.deferred-image-source@1");

  const normalizedHtml = resolvedImages === undefined
    ? undefined
    : normalizeSyntaxHighlightingHtml(resolvedImages.html);
  if (normalizedHtml?.replacements) rulesApplied.push("generic.syntax-highlight-table-to-code@1");

  const normalizedContent = normalizedHtml?.html ?? input.content;
  if (
    utf8ByteLength(normalizedContent) > transformInputByteLimit(input.maxOutputBytes) ||
    (input.mediaType !== "text/plain" &&
      !htmlStructureWithinBudget(normalizedContent, input.maxDepth, input.maxNodes))
  )
    throw new Error(input.outputBudgetErrorCode);
  const result = input.mediaType === "text/plain"
    ? { document: contentFromText(input.content, input), rulesApplied: ["generic.plain-text-to-content"] }
    : contentFromHtml({ ...input, raw: input.raw ?? input.content, html: normalizedContent });
  for (const rule of result.rulesApplied) if (!rulesApplied.includes(rule)) rulesApplied.push(rule);
  return createRepresentationsFromContent({
    document: result.document, maxOutputBytes: input.maxOutputBytes,
    outputBudgetErrorCode: input.outputBudgetErrorCode, rulesApplied, title: input.title,
  });
}
