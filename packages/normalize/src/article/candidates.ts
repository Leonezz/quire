import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

import type { ContentStats } from "../article-content-stats";
import { QuireDefuddle } from "../article-defuddle";
import { droppedEmbedCount, embedSites } from "../article-embed-omissions";
import { preextractArticleDocument } from "../article-preextract";
import {
  normalizedDirection,
  normalizedOptionalString,
  normalizedPublishedAt,
  preferredExtractedTitle,
} from "./metadata";
import type { DocumentLike, ExtractionCandidate, ExtractorInput } from "./types";

const DEFUDDLE_MIN_TEXT_CHARACTERS = 600;
const DEFUDDLE_MIN_RELATIVE_TEXT_RATIO = 0.5;
const MIN_RICH_CATEGORY_RETENTION_RATIO = 0.6;
export const MIN_SELECTED_ARTICLE_TEXT_CHARACTERS = 80;

// richUnits order: pre, figure, picture, image, table, math, noteref, endnotes, link, citation, heading, list, details.
const NAVIGATION_HEAVY_RICH_UNITS = new Set([8, 10, 11]);

export function documentFromHtml(html: string, source: string) {
  const parsed = parseHTML(html).document as unknown as DocumentLike;
  // LinkeDOM uses the first element of an HTML fragment as documentElement.
  // Reading its .body would then create a body *inside* the article. Bounding
  // extraction to a clone of that article would duplicate its entire content.
  if (parsed.documentElement?.localName !== "html") {
    const shell = parsed.createElement("html");
    const head = parsed.createElement("head");
    const body = parsed.createElement("body");
    shell.append(head, body);
    for (const child of Array.from(parsed.childNodes)) {
      if (child.nodeType === 10) continue; // Keep the doctype on the document.
      const tag = child.nodeType === 1 ? (child as Element).localName : undefined;
      if (tag === "head" || tag === "body") {
        const target = tag === "head" ? head : body;
        for (const attr of Array.from((child as Element).attributes)) target.setAttribute(attr.name, attr.value);
        for (const node of Array.from(child.childNodes)) target.appendChild(node);
        child.remove();
      } else body.appendChild(child);
    }
    parsed.appendChild(shell);
  }
  for (const wrapper of Array.from(parsed.querySelectorAll("font, center"))) {
    const parent = wrapper.parentNode;
    if (!parent) continue;
    while (wrapper.firstChild) parent.insertBefore(wrapper.firstChild, wrapper);
    wrapper.remove();
  }
  for (const existing of parsed.querySelectorAll("base")) existing.remove();
  const base = parsed.createElement("base");
  base.setAttribute("href", source);
  parsed.head.prepend(base);
  return parsed;
}

function offlineExtractorDocument(sourceDocument: DocumentLike, source: string) {
  const document = sourceDocument.cloneNode(true) as unknown as DocumentLike;
  Object.defineProperties(document, {
    defaultView: { configurable: true, value: { location: new URL(source) } },
    ownerWindow: { configurable: true, value: null },
    window: { configurable: true, value: null },
  });
  return document;
}

function boundedExtractorDocument(sourceDocument: DocumentLike, root: Element, source: string) {
  const document = sourceDocument.cloneNode(true) as unknown as DocumentLike;
  if (!document.body) throw new Error("SOURCE_ARTICLE_BOUNDARY_INVALID");
  document.body.replaceChildren(root.cloneNode(true));
  return offlineExtractorDocument(document, source);
}

export function assertDocumentBudget(document: DocumentLike, maxDepth: number, maxNodes: number) {
  const root = document.documentElement;
  if (!root) throw new Error("SOURCE_ARTICLE_INVALID");
  let nodes = 0;
  const stack: { depth: number; element: Element }[] = [{ depth: 1, element: root }];
  while (stack.length) {
    const current = stack.pop()!;
    nodes += 1;
    if (nodes > maxNodes || current.depth > maxDepth) {
      throw new Error("SOURCE_REPRESENTATION_BUDGET_EXCEEDED");
    }
    for (const child of Array.from(current.element.children)) {
      stack.push({ depth: current.depth + 1, element: child });
    }
  }
}

function candidateRetainsSourceRichStructure(
  candidateRichUnits: readonly number[],
  sourceRichUnits: readonly number[],
) {
  return sourceRichUnits.every(
    (sourceCount, index) =>
      sourceCount === 0 ||
      NAVIGATION_HEAVY_RICH_UNITS.has(index) ||
      (candidateRichUnits[index] ?? 0) >=
        Math.max(1, Math.ceil(sourceCount * MIN_RICH_CATEGORY_RETENTION_RATIO)),
  );
}

export function defuddlePassesQualityGate(input: {
  stats: ContentStats;
  readabilityStats?: ContentStats;
  sourceRichUnits: readonly number[];
}) {
  const { stats, readabilityStats } = input;
  const retainsText =
    readabilityStats === undefined ||
    stats.textCharacters >= readabilityStats.textCharacters * DEFUDDLE_MIN_RELATIVE_TEXT_RATIO;
  return (
    stats.textCharacters >= DEFUDDLE_MIN_TEXT_CHARACTERS &&
    candidateRetainsSourceRichStructure(stats.richUnits, input.sourceRichUnits) &&
    retainsText
  );
}

export function readabilityPassesQualityGate(
  stats: ContentStats,
  sourceRichUnits: readonly number[],
) {
  return (
    stats.textCharacters >= MIN_SELECTED_ARTICLE_TEXT_CHARACTERS &&
    candidateRetainsSourceRichStructure(stats.richUnits, sourceRichUnits)
  );
}

export function defuddleCandidate(
  input: ExtractorInput,
  source: string,
): ExtractionCandidate | undefined {
  const offlineFetch: typeof globalThis.fetch = async () => {
    throw new Error("SOURCE_ARTICLE_EXTRACTOR_NETWORK_FORBIDDEN");
  };
  const result = new QuireDefuddle(input.document, {
    debug: false,
    fetch: offlineFetch,
    includeReplies: false,
    markdown: false,
    standardize: false,
    url: source,
    useAsync: false,
  }).parse();
  if (!result.content?.trim()) return undefined;
  return {
    byline: normalizedOptionalString(result.author, 500),
    content: result.content,
    droppedEmbeds: droppedEmbedCount(input.embedSites, result.content, source),
    lang: normalizedOptionalString(result.language, 64),
    preextractionRules: input.preextractionRules,
    publishedAt: normalizedPublishedAt(result.published),
    sourcePath: "article.extractor.defuddle",
    title: normalizedOptionalString(result.title, 500) ?? "",
  };
}

export function readabilityCandidate(
  input: ExtractorInput,
  source: string,
  maxNodes: number,
): ExtractionCandidate | undefined {
  const result = new Readability(input.document, {
    charThreshold: 120,
    keepClasses: true,
    maxElemsToParse: maxNodes,
  }).parse();
  if (!result?.content?.trim()) return undefined;
  return {
    byline: normalizedOptionalString(result.byline, 500),
    content: result.content,
    dir: normalizedDirection(result.dir),
    droppedEmbeds: droppedEmbedCount(input.embedSites, result.content, source),
    lang: normalizedOptionalString(result.lang, 64),
    preextractionRules: input.preextractionRules,
    publishedAt: normalizedPublishedAt(result.publishedTime),
    sourcePath: "article.extractor.readability",
    title: normalizedOptionalString(result.title, 500) ?? "",
  };
}

export function uniqueSemanticArticleRoot(document: DocumentLike) {
  const articleBodies = Array.from(document.querySelectorAll("[itemprop~='articleBody']"));
  if (articleBodies.length === 1) return articleBodies[0];
  if (articleBodies.length > 1) return undefined;

  const articles = Array.from(document.querySelectorAll("article"));
  if (articles.length === 1) return articles[0];

  const mainLandmarks = Array.from(document.querySelectorAll("main, [role='main']"));
  if (mainLandmarks.length !== 1) return undefined;
  const main = mainLandmarks[0];
  if (articles.length === 0) return main;

  const containedArticles = articles.filter((candidate) => main.contains(candidate));
  return containedArticles.length === 1 ? containedArticles[0] : undefined;
}

export function extractorDocumentFor(
  document: DocumentLike,
  root: Element,
  source: string,
): ExtractorInput {
  const extractorDocument =
    root === document.body
      ? offlineExtractorDocument(document, source)
      : boundedExtractorDocument(document, root, source);
  const preextractionRules = preextractArticleDocument(extractorDocument, source);
  return {
    document: extractorDocument,
    embedSites: extractorDocument.body ? embedSites(extractorDocument.body, source) : [],
    preextractionRules,
  };
}

export function unionRichUnits(
  candidates: readonly (ExtractionCandidate | undefined)[],
  statsOf: (html: string) => ContentStats,
) {
  return candidates
    .filter((candidate): candidate is ExtractionCandidate => candidate !== undefined)
    .map((candidate) => statsOf(candidate.content).richUnits)
    .reduce<number[]>(
      (union, units) => units.map((count, index) => Math.max(count, union[index] ?? 0)),
      [],
    );
}

export function semanticRootCandidate(root: Element): ExtractionCandidate | undefined {
  const content = root.outerHTML.trim();
  if (!content) return undefined;
  return {
    content,
    sourcePath: "article.extractor.semantic-root",
    title: preferredExtractedTitle(content) ?? "",
  };
}

export function siteAdapterCandidate(
  content: string,
  metadata: {
    byline?: string;
    dir?: "ltr" | "rtl";
    lang?: string;
    preextractionRules?: readonly string[];
    publishedAt?: string;
    title?: string;
  },
): ExtractionCandidate | undefined {
  const normalizedContent = content.trim();
  if (!normalizedContent) return undefined;
  return {
    ...metadata,
    content: normalizedContent,
    sourcePath: "article.extractor.site-adapter",
    title: metadata.title ?? preferredExtractedTitle(normalizedContent) ?? "",
  };
}

export function candidateRules(sourcePath: ExtractionCandidate["sourcePath"]) {
  if (sourcePath === "article.extractor.defuddle") {
    return [
      "article.dom.linkedom@0.18.13",
      "article.extractor.semantic-boundary.v1",
      "article.extractor.structure-retention.v2",
      "article.extractor.defuddle@0.19.3",
      "article.extractor.defuddle.options.v2",
    ];
  }
  if (sourcePath === "article.extractor.readability") {
    return [
      "article.dom.linkedom@0.18.13",
      "article.extractor.semantic-boundary.v1",
      "article.extractor.structure-retention.v2",
      "article.extractor.readability@0.6.0",
      "article.extractor.readability.options.v1",
    ];
  }
  if (sourcePath === "article.extractor.site-adapter") {
    return ["article.dom.linkedom@0.18.13", "article.extractor.site-adapter.v1"];
  }
  return [
    "article.dom.linkedom@0.18.13",
    "article.extractor.semantic-boundary.v1",
    "article.extractor.structure-retention.v2",
    "article.extractor.semantic-root.v1",
  ];
}
