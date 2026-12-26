import type { ContentMaterialization, ContentRepresentation } from "../model";
import { squeeze } from "../platforms/recipe-compiler";
import { decodeDocument, DOCUMENT_SCHEMA, walkContent, type Dest, type Resource } from "@read/content";
import { sha256Identity } from "../representations";
import { countWordUnits } from "./inspect";
import type {
  AgentExtractionApplyOutcome,
  AgentExtractionCounts,
  AgentExtractionDiagnostic,
  AgentExtractionTestReport,
  AgentMediaOutlineEntry,
  ExtractionOrigin,
} from "./types";

export interface ParsedAgentCaptureContext {
  sourceId?: string;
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

// Inline and MIME bytes never enter an agent report. Remote links and local
// figure identifiers are useful for cross-sample comparisons and inspection.
function resourceUrl(resource: Resource | undefined): string | undefined {
  for (const { locator } of resource?.variants ?? []) {
    if (locator.kind === "remote" || locator.kind === "figure") return locator.url;
  }
  return undefined;
}

function destinationUrl(dest: Dest, resources: Map<string, Resource>): string | undefined {
  if (dest.kind === "url") return dest.url;
  if (dest.kind === "resource") return resourceUrl(resources.get(dest.target));
  if (dest.kind === "unresolved") return dest.fallbackUrl;
  return undefined;
}

export function summarizeContent(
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
  const readers = representations.filter((r) => r.purpose === "reader");
  if (readers.length !== 1 || readers[0]?.schema !== DOCUMENT_SCHEMA) {
    return failAgentExtraction("Expected a single content document.").report;
  }
  const decoded = decodeDocument(readers[0].content);
  if (!decoded.ok) return failAgentExtraction(`Invalid content document (${decoded.stage}): ${decoded.errors[0]}`).report;
  const doc = decoded.value;
  if (!doc.body.length) return failAgentExtraction("The extracted document is empty.").report;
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
  const resources = new Map(doc.resources.map((r) => [r.id, r]));
  const depicts = new Map<string, { media: string; atMs: number }>();
  for (const rel of doc.relations) {
    if (rel.kind === "depictsAt") depicts.set(rel.from, { media: rel.media, atMs: rel.atMs });
  }

  // Containment supplies the link and figure context. In particular, a lone
  // image in a paragraph does not acquire a synthetic figure or change role.
  type Context = { figureId?: string; linkUrl?: string };
  const context = new Map<string, Context>();
  const positions: { order: number; top: number }[] = [];
  let order = 0;
  let top = -1;
  let firstHeading = -1;
  let lastHeading = -1;
  walkContent(doc.body, (node, parent) => {
    order++;
    if (parent === undefined) top++;
    const inherited = parent === undefined ? {} : context.get(parent) ?? {};
    let own = inherited;
    if (node.func === "figure") own = { ...inherited, figureId: node.id };
    if (node.func === "link" || node.func === "ref") {
      const linkUrl = destinationUrl(node.dest, resources);
      if (linkUrl) own = { ...inherited, linkUrl };
    }
    context.set(node.id, own);

    switch (node.func) {
      case "heading":
        if (node.id !== doc.meta.titleNode) {
          counts.headings++;
          if (firstHeading < 0) firstHeading = order;
          lastHeading = order;
        }
        break;
      case "par": counts.paragraphs++; break;
      case "raw": if (node.block) counts.codeBlocks++; break;
      case "math.equation": if (node.block) counts.mathBlocks++; break;
      case "table": counts.tables++; break;
      case "figure": counts.figures++; break;
      case "enum": case "list": case "terms": counts.lists++; break;
      case "quote": counts.blockquotes++; break;
      case "q.callout": counts.callouts++; break;
      case "q.footnote": counts.footnotes++; break;
      case "image": {
        const index = counts.images++;
        if (mediaOutline.length >= MAX_MEDIA_OUTLINE_ENTRIES) break;
        // Document validation guarantees at least one variant for every image.
        const resource = resources.get(node.source)!;
        const variant = resource.variants.find((v) =>
          v.locator.kind === "remote" || v.locator.kind === "figure" || v.locator.kind === "inline"
        ) ?? resource.variants[0]!;
        const { locator } = variant;
        const url = locator.kind === "remote" || locator.kind === "figure" ? locator.url : undefined;
        const width = node.sourceBox?.widthPx ?? variant.widthPx;
        const height = node.sourceBox?.heightPx ?? variant.heightPx;
        const maxDisplayWidth = node.sourceBox?.maxWidthPx;
        const linkHost = normalizedHostOf(own.linkUrl);
        const depictsAt = own.figureId && depicts.get(own.figureId);
        positions.push({ order, top });
        mediaOutline.push({
          index, role: node.role, resourceId: node.source, locator: locator.kind,
          position: "in_body", alt: node.alt ?? "", ...own,
          ...(depictsAt ? { depictsAt } : {}),
          ...(url ? { url } : {}),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(maxDisplayWidth !== undefined ? { maxDisplayWidth } : {}),
          ...(linkHost ? { linkHost } : {}),
          externalLink: !!linkHost && linkHost !== sourceHost,
        });
        break;
      }
    }
  }, ({ id }, parent) => context.set(id, context.get(parent) ?? {}));
  for (const [i, media] of mediaOutline.entries()) {
    const pos = positions[i]!;
    if (pos.order < firstHeading) media.position = "before_first_heading";
    else if (doc.body.length >= 4 && pos.top === doc.body.length - 1 && pos.order > lastHeading) {
      media.position = "after_last_heading";
    }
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
  if (meta.rawPreCount > counts.codeBlocks) {
    const msg = `Page contains ${meta.rawPreCount} <pre> block(s), but ${counts.codeBlocks} code blocks were extracted — verify your selector did not exclude code.`;
    diagnostics.push({
      code: "CODE_BLOCKS_DROPPED",
      severity: "warning",
      message: msg,
    });
    notes.push(msg);
  }

  // Invariant 3: Rich-structure conservation (data <table> -> tables).
  const rawDataTables = meta.rawDataTableCount ?? 0;
  if (rawDataTables > counts.tables) {
    const msg = `Page contains ${rawDataTables} data <table> element(s), but ${counts.tables} tables survived extraction — verify your selector or transforms did not drop tabular data.`;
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
        (m.figureId !== undefined &&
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
              : "no declared width";
        return `#${m.index} (${m.alt || m.url || m.resourceId}, ${sizePart}${hostPart})`;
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
