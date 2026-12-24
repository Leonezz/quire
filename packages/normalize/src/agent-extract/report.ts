import type { ContentMaterialization, ContentRepresentation } from "../model";
import { squeeze } from "../platforms/recipe-compiler";
import type {
  ReaderDocumentV2,
  ReaderV2FlowNode,
  ReaderV2Image,
  ReaderV2PhrasingNode,
} from "../reader-document-v2-contract";
import { sha256Identity } from "../representations";
import { countWordUnits } from "./inspect";
import type {
  AgentExtractionApplyOutcome,
  AgentExtractionCounts,
  AgentExtractionDiagnostic,
  AgentExtractionTestReport,
  AgentMediaOutlineEntry,
  AgentMediaPosition,
  ExtractionOrigin,
} from "./types";

export interface ParsedAgentCaptureContext {
  bytes: Uint8Array;
  rawHtml: string;
  document: Document;
  isEmailCapture?: boolean;
  sourceUrl: string;
  safeBaseUrl: string;
  fallbackTitle?: string;
  headTitle?: string;
  rawPreCount: number;
  rawDataTableCount: number;
  rawLang?: string;
  rawDir?: "ltr" | "rtl";
  budget: {
    maxDepth: number;
    maxNodes: number;
    maxOutputBytes: number;
  };
}

export function failAgentExtraction(error: string): AgentExtractionApplyOutcome {
  return {
    ok: false,
    error,
    report: {
      ok: false,
      error,
      reusableForDomain: false,
      words: 0,
      mediaOutline: [],
      diagnostics: [],
      firstBlocks: [],
      lastBlocks: [],
      notes: [],
    },
  };
}

export function normalizedIsoDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const d = new Date(trimmed);
  return Number.isFinite(d.valueOf()) ? d.toISOString() : undefined;
}

function normalizedHostOf(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const host = new URL(rawUrl).hostname.trim().toLowerCase().replace(/^www\./u, "");
    return host && host !== "capture.local" && host !== "mail.local" ? host : undefined;
  } catch {
    return undefined;
  }
}

export function isDegradedTitle(
  title: string | undefined,
  sourceUrl: string | undefined,
): boolean {
  const cleaned = squeeze(title).toLowerCase().replace(/^www\./u, "");
  if (!cleaned || cleaned === "untitled" || cleaned === "(no subject)" || cleaned === "capture.local") {
    return true;
  }
  const host = normalizedHostOf(sourceUrl);
  return Boolean(host && cleaned === host);
}

export function declaredHeadTitleOf(
  document: Document,
  rawHtml?: string,
): string | undefined {
  const og = squeeze(
    document
      .querySelector("meta[property='og:title'], meta[name='twitter:title']")
      ?.getAttribute("content"),
  );
  if (og) return og.slice(0, 300);

  const domTitle =
    squeeze(document.title) ||
    squeeze(document.querySelector("title")?.textContent);
  if (domTitle) return domTitle.slice(0, 300);

  if (rawHtml) {
    const match = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(rawHtml);
    if (match?.[1]) {
      const extracted = squeeze(
        match[1]
          .replace(/&amp;/giu, "&")
          .replace(/&lt;/giu, "<")
          .replace(/&gt;/giu, ">")
          .replace(/&quot;/giu, '"')
          .replace(/&#39;/giu, "'"),
      );
      if (extracted) return extracted.slice(0, 300);
    }
  }
  return undefined;
}

export function fallbackTitleOf(
  document: Document,
  url: string,
  options?: { rawHtml?: string; fallbackTitle?: string },
): string {
  const og = squeeze(
    document
      .querySelector("meta[property='og:title'], meta[name='twitter:title']")
      ?.getAttribute("content"),
  );
  if (og) return og.slice(0, 300);

  const h1 = squeeze(document.querySelector("article h1, main h1, h1")?.textContent);
  if (h1) return h1.slice(0, 300);

  const headTitle = declaredHeadTitleOf(document, options?.rawHtml);
  if (headTitle) return headTitle;

  const provided = squeeze(options?.fallbackTitle);
  if (provided && !isDegradedTitle(provided, url)) {
    return provided.slice(0, 300);
  }

  return normalizedHostOf(url) ?? provided ?? "Untitled";
}

export function fallbackBylineOf(document: Document): string | undefined {
  const meta = squeeze(
    document
      .querySelector("meta[name='author'], meta[property='article:author']")
      ?.getAttribute("content"),
  );
  return meta ? meta.slice(0, 200) : undefined;
}

export function fallbackPublishedOf(document: Document): string | undefined {
  const raw =
    squeeze(
      document
        .querySelector(
          "meta[property='article:published_time'], meta[name='date'], meta[itemprop='datePublished']",
        )
        ?.getAttribute("content"),
    ) || squeeze(document.querySelector("time[datetime]")?.getAttribute("datetime"));
  return normalizedIsoDate(raw);
}

export function buildMaterialization(input: {
  bytes: Uint8Array;
  representations: ContentRepresentation[];
  rulesApplied: string[];
  sourcePath: string;
}): ContentMaterialization {
  const captureIdentity = sha256Identity(input.bytes);
  const primaryPayload = input.representations
    .map((r) => `${r.schema}:${r.contentIdentity}`)
    .join("|");
  return {
    identity: sha256Identity(primaryPayload),
    provenance: {
      captureIdentity,
      producer: {
        evidence: [],
        key: "generic",
        version: "1",
      },
      rulesApplied: input.rulesApplied,
      selectedCandidate: {
        mediaType: "text/html",
        role: "full",
        sourcePath: input.sourcePath,
      },
    },
    quality: {
      completeness: "declared_full",
      conformance: "conformant",
      identityConfidence: "strong",
      safety: "safe",
      warnings: [],
    },
    representations: [...input.representations],
    sourceIdentity: captureIdentity,
  };
}

const MAX_MEDIA_OUTLINE_ENTRIES = 12;

function blockContainsHeading(block: ReaderV2FlowNode): boolean {
  if (block.type === "heading") return true;
  if (block.type === "section") {
    return block.children.some(blockContainsHeading);
  }
  return false;
}

function isStandaloneParagraphImage(nodes: readonly ReaderV2PhrasingNode[]): boolean {
  const meaningful = nodes.filter(
    (n) => !(n.type === "text" && n.value.trim().length === 0) && n.type !== "break",
  );
  if (meaningful.length !== 1) return false;
  const sole = meaningful[0]!;
  if (sole.type === "image") return true;
  if (sole.type === "link") {
    const inner = sole.children.filter(
      (n) => !(n.type === "text" && n.value.trim().length === 0) && n.type !== "break",
    );
    return inner.length === 1 && inner[0]?.type === "image";
  }
  return false;
}

export function summarizeReaderV2(
  representations: readonly ContentRepresentation[],
  meta: {
    origin: ExtractionOrigin;
    reusableForDomain: boolean;
    title: string;
    sourceUrl?: string;
    headTitle?: string;
    byline?: string;
    publishedAt?: string;
    rawPreCount: number;
    rawDataTableCount?: number;
  },
): AgentExtractionTestReport {
  const v2Rep = representations.find((r) => r.schema === "reader.document.v2");
  const gfmRep = representations.find((r) => r.schema === "agent.gfm.v1");
  const plainRep = representations.find((r) => r.schema === "selection.text.v1");
  const counts: AgentExtractionCounts = {
    headings: 0,
    paragraphs: 0,
    codeBlocks: 0,
    images: 0,
    figures: 0,
    tables: 0,
    mathBlocks: 0,
    lists: 0,
    blockquotes: 0,
    callouts: 0,
    footnotes: 0,
  };

  const mediaOutline: AgentMediaOutlineEntry[] = [];
  const sourceHost = normalizedHostOf(meta.sourceUrl);
  let totalImagesIndexed = 0;

  const pushMediaEntry = (
    img: ReaderV2Image,
    role: "figure" | "inline",
    position: AgentMediaPosition,
    linkUrl?: string,
  ) => {
    totalImagesIndexed += 1;
    if (mediaOutline.length >= MAX_MEDIA_OUTLINE_ENTRIES) return;
    const linkHost = normalizedHostOf(linkUrl);
    const externalLink = Boolean(
      linkHost && (!sourceHost || linkHost !== sourceHost),
    );
    mediaOutline.push({
      index: totalImagesIndexed - 1,
      role,
      position,
      url: img.url,
      alt: img.alt,
      ...(img.width !== undefined ? { width: img.width } : {}),
      ...(img.height !== undefined ? { height: img.height } : {}),
      ...(img.maxDisplayWidth !== undefined
        ? { maxDisplayWidth: img.maxDisplayWidth }
        : {}),
      ...(linkUrl ? { linkUrl } : {}),
      ...(linkHost ? { linkHost } : {}),
      externalLink,
    });
  };

  if (v2Rep) {
    const doc = JSON.parse(v2Rep.content) as ReaderDocumentV2;
    let firstHeadingIdx = -1;
    let lastHeadingIdx = -1;
    doc.children.forEach((b, idx) => {
      if (blockContainsHeading(b)) {
        if (firstHeadingIdx < 0) firstHeadingIdx = idx;
        lastHeadingIdx = idx;
      }
    });

    const totalTopBlocks = doc.children.length;
    const positionForTopIndex = (topIdx: number): AgentMediaPosition => {
      if (firstHeadingIdx >= 0 && topIdx < firstHeadingIdx) {
        return "before_first_heading";
      }
      if (
        totalTopBlocks >= 4 &&
        topIdx === totalTopBlocks - 1 &&
        (lastHeadingIdx < 0 || topIdx > lastHeadingIdx)
      ) {
        return "after_last_heading";
      }
      return "in_body";
    };

    const walkPhrasing = (
      nodes: readonly ReaderV2PhrasingNode[],
      role: "figure" | "inline",
      position: AgentMediaPosition,
      activeLinkUrl?: string,
    ) => {
      for (const node of nodes) {
        if (node.type === "image") {
          counts.images += 1;
          pushMediaEntry(node, role, position, activeLinkUrl);
        } else if (node.type === "link") {
          walkPhrasing(node.children, role, position, node.url);
        } else if ("children" in node && Array.isArray(node.children)) {
          walkPhrasing(node.children, role, position, activeLinkUrl);
        }
      }
    };

    const walkBlock = (b: ReaderV2FlowNode, position: AgentMediaPosition) => {
      switch (b.type) {
        case "heading":
          counts.headings += 1;
          break;
        case "paragraph": {
          counts.paragraphs += 1;
          const role = isStandaloneParagraphImage(b.children) ? "figure" : "inline";
          walkPhrasing(b.children, role, position);
          break;
        }
        case "algorithm":
          walkPhrasing(b.caption, "inline", position);
          for (const line of b.children) walkPhrasing(line.children, "inline", position);
          break;
        case "code":
          counts.codeBlocks += 1;
          if (b.caption) walkPhrasing(b.caption, "inline", position);
          break;
        case "descriptionList":
          counts.lists += 1;
          for (const item of b.children) {
            if (item.type === "descriptionTerm") walkPhrasing(item.children, "inline", position);
            else for (const child of item.children) walkBlock(child, position);
          }
          break;
        case "figure":
          counts.figures += 1;
          counts.images += b.media.length;
          for (const img of b.media) {
            pushMediaEntry(img, "figure", position);
          }
          break;
        case "table":
          counts.tables += 1;
          break;
        case "math":
          counts.mathBlocks += 1;
          break;
        case "list":
          counts.lists += 1;
          for (const item of b.children) {
            for (const child of item.children) walkBlock(child, position);
          }
          break;
        case "blockquote":
          if (b.callout) counts.callouts += 1;
          else counts.blockquotes += 1;
          for (const child of b.children) walkBlock(child, position);
          break;
        case "footnoteDefinition":
          counts.footnotes += 1;
          for (const child of b.children) walkBlock(child, position);
          break;
        case "section":
          for (const child of b.children) walkBlock(child, position);
          break;
      }
    };

    doc.children.forEach((block, topIdx) => {
      walkBlock(block, positionForTopIndex(topIdx));
    });
  }

  const gfmBlocks = (gfmRep?.content ?? "")
    .split(/\n{2,}/u)
    .map((chunk) => squeeze(chunk).slice(0, 180))
    .filter((chunk) => chunk.length > 0 && chunk !== `# ${squeeze(meta.title)}`);

  const words = countWordUnits(plainRep?.content ?? gfmRep?.content ?? "");
  const diagnostics: AgentExtractionDiagnostic[] = [];
  const notes: string[] = [];

  // Invariant 1: Metadata conservation (title must not degrade to bare hostname/Untitled when <head> declares one).
  if (isDegradedTitle(meta.title, meta.sourceUrl)) {
    const msg =
      meta.headTitle && !isDegradedTitle(meta.headTitle, meta.sourceUrl)
        ? `Extracted title degraded to "${meta.title}" while page <head> declares "${meta.headTitle}". Add metadataSelectors.title (e.g. ["meta[property='og:title']", "h1", "title"]) or explicit metadata.title.`
        : `Extracted title degraded to "${meta.title}". Provide metadataSelectors.title or explicit metadata.title if the capture carries an issue/article title.`;
    diagnostics.push({
      code: "TITLE_DEGRADED_TO_HOSTNAME",
      severity: "warning",
      message: msg,
    });
    notes.push(msg);
  }

  // Invariant 2: Rich-structure conservation (<pre> -> codeBlocks).
  if (meta.rawPreCount > 0 && counts.codeBlocks === 0) {
    const msg = `Page contains ${meta.rawPreCount} <pre> block(s), but 0 codeBlocks were extracted — verify your selector did not exclude code.`;
    diagnostics.push({
      code: "CODE_BLOCKS_DROPPED",
      severity: "warning",
      message: msg,
    });
    notes.push(msg);
  }

  // Invariant 3: Rich-structure conservation (data <table> -> tables).
  const rawDataTables = meta.rawDataTableCount ?? 0;
  if (rawDataTables > 0 && counts.tables === 0) {
    const msg = `Page contains ${rawDataTables} data <table> element(s), but 0 tables survived into ReaderDocumentV2 — verify your selector or transforms did not drop tabular data.`;
    diagnostics.push({
      code: "DATA_TABLES_DROPPED",
      severity: "warning",
      message: msg,
    });
    notes.push(msg);
  }

  // Invariant 4: Leading pre-heading media link-graph & geometry invariant.
  const leadingSuspects = mediaOutline.filter(
    (m) =>
      m.position === "before_first_heading" &&
      (m.externalLink ||
        (m.role === "figure" &&
          m.maxDisplayWidth === undefined &&
          m.width === undefined)),
  );
  if (leadingSuspects.length > 0) {
    const summary = leadingSuspects
      .slice(0, 3)
      .map((m) => {
        const hostPart = m.externalLink && m.linkHost ? `, links to external ${m.linkHost}` : "";
        const sizePart =
          m.maxDisplayWidth !== undefined
            ? `maxDisplayWidth=${m.maxDisplayWidth}px`
            : m.width !== undefined
              ? `width=${m.width}px`
              : "unconstrained width (full column)";
        return `#${m.index} (${m.alt || m.url}, ${sizePart}${hostPart})`;
      })
      .join("; ");
    const msg = `Leading media appears before the first heading: ${summary}. Verify in mediaOutline whether these are hero figures or masthead/sponsor banners to strip via removeSelectors.`;
    diagnostics.push({
      code: "LEADING_UNCONSTRAINED_EXTERNAL_MEDIA",
      severity: "warning",
      message: msg,
    });
    notes.push(msg);
  }

  if (meta.reusableForDomain) {
    notes.push("Selector recipe is structurally specific and eligible for domain-wide reuse.");
  }

  return {
    ok: true,
    origin: meta.origin,
    reusableForDomain: meta.reusableForDomain,
    title: meta.title,
    ...(meta.headTitle ? { headTitle: meta.headTitle } : {}),
    ...(meta.byline ? { byline: meta.byline } : {}),
    ...(meta.publishedAt ? { publishedAt: meta.publishedAt } : {}),
    words,
    counts,
    mediaOutline,
    diagnostics,
    firstBlocks: gfmBlocks.slice(0, 3),
    lastBlocks: gfmBlocks.slice(-3),
    notes,
  };
}
