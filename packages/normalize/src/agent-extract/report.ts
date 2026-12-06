import type { ContentMaterialization, ContentRepresentation } from "../model";
import { squeeze } from "../platforms/recipe-compiler";
import type { ReaderDocumentV2 } from "../reader-document-v2-contract";
import { sha256Identity } from "../representations";
import { countWordUnits } from "./inspect";
import type {
  AgentExtractionApplyOutcome,
  AgentExtractionCounts,
  AgentExtractionTestReport,
  ExtractionOrigin,
} from "./types";

export interface ParsedAgentCaptureContext {
  bytes: Uint8Array;
  rawHtml: string;
  document: Document;
  safeBaseUrl: string;
  rawPreCount: number;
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

export function fallbackTitleOf(document: Document, url: string): string {
  const og = squeeze(
    document
      .querySelector("meta[property='og:title'], meta[name='twitter:title']")
      ?.getAttribute("content"),
  );
  if (og) return og.slice(0, 300);
  const h1 = squeeze(document.querySelector("article h1, main h1, h1")?.textContent);
  if (h1) return h1.slice(0, 300);
  const docTitle = squeeze(document.title);
  if (docTitle) return docTitle.slice(0, 300);
  try {
    return new URL(url).hostname;
  } catch {
    return "Untitled";
  }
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

export function summarizeReaderV2(
  representations: readonly ContentRepresentation[],
  meta: {
    origin: ExtractionOrigin;
    reusableForDomain: boolean;
    title: string;
    byline?: string;
    publishedAt?: string;
    rawPreCount: number;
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

  if (v2Rep) {
    const doc = JSON.parse(v2Rep.content) as ReaderDocumentV2;
    const walkBlock = (b: ReaderDocumentV2["children"][number]) => {
      switch (b.type) {
        case "heading":
          counts.headings += 1;
          break;
        case "paragraph":
          counts.paragraphs += 1;
          for (const inline of b.children) {
            if (inline.type === "image") counts.images += 1;
          }
          break;
        case "code":
          counts.codeBlocks += 1;
          break;
        case "figure":
          counts.figures += 1;
          counts.images += b.media.length;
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
            for (const child of item.children) walkBlock(child);
          }
          break;
        case "blockquote":
          if (b.callout) counts.callouts += 1;
          else counts.blockquotes += 1;
          for (const child of b.children) walkBlock(child);
          break;
        case "footnoteDefinition":
          counts.footnotes += 1;
          for (const child of b.children) walkBlock(child);
          break;
        case "section":
          for (const child of b.children) walkBlock(child);
          break;
      }
    };
    for (const block of doc.children) walkBlock(block);
  }

  const gfmBlocks = (gfmRep?.content ?? "")
    .split(/\n{2,}/u)
    .map((chunk) => squeeze(chunk).slice(0, 180))
    .filter((chunk) => chunk.length > 0 && chunk !== `# ${squeeze(meta.title)}`);

  const words = countWordUnits(plainRep?.content ?? gfmRep?.content ?? "");
  const notes: string[] = [];
  if (meta.rawPreCount > 0 && counts.codeBlocks === 0) {
    notes.push(
      `Page contains ${meta.rawPreCount} <pre> block(s), but 0 codeBlocks were extracted — verify your selector did not exclude code.`,
    );
  }
  if (meta.reusableForDomain) {
    notes.push("Selector recipe is structurally specific and eligible for domain-wide reuse.");
  }

  return {
    ok: true,
    origin: meta.origin,
    reusableForDomain: meta.reusableForDomain,
    title: meta.title,
    ...(meta.byline ? { byline: meta.byline } : {}),
    ...(meta.publishedAt ? { publishedAt: meta.publishedAt } : {}),
    words,
    counts,
    firstBlocks: gfmBlocks.slice(0, 3),
    lastBlocks: gfmBlocks.slice(-3),
    notes,
  };
}
