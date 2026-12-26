import { DOCUMENT_SCHEMA } from "@read/content";
import { createMarkdownRepresentations, type ContentMaterialization, type NormalizationProblem } from "@read/normalize";
import type { MaterialRecord } from "../shared/contracts";
import { readingMinutes } from "./reading-time";

export const NORMALIZE_BUDGET = { maxBytes: 8 * 1024 * 1024, maxDepth: 100, maxNodes: 100_000, maxOutputBytes: 8 * 1024 * 1024 };

type ReaderRepresentation = NonNullable<MaterialRecord["reader"]>;

function readerOf(by: (schema: string) => string | undefined): ReaderRepresentation | undefined {
  const payload = by(DOCUMENT_SCHEMA);
  return payload ? { schema: DOCUMENT_SCHEMA, payload } : undefined;
}

/** The canonical document, Markdown and plain text an article materialization produced. */
export function pickRepresentations(materialization: ContentMaterialization): Pick<MaterialRecord, "reader" | "markdown" | "plain"> {
  const by = (schema: string) => materialization.representations.find((r) => r.schema === schema)?.content;
  const reader = readerOf(by);
  const markdown = by("agent.gfm.v1");
  const plain = by("selection.text.v1");
  return { ...(reader ? { reader } : {}), ...(markdown ? { markdown } : {}), ...(plain ? { plain } : {}) };
}

/**
 * Reader representations, markdown and quality for Markdown content; shared by files, feeds and agent artifacts.
 * With `extractLeadingTitle`, a leading plain-text `# H1` is bound to the document title.
 */
export function markdownParts(
  content: string,
  baseUri: string,
  options: Pick<Parameters<typeof createMarkdownRepresentations>[0], "extractLeadingTitle" | "showNotes" | "mediaKind" | "sourceId" | "durationSec" | "artifact"> = {},
): Pick<MaterialRecord, "reader" | "markdown" | "plain" | "readingMinutes" | "quality" | "problems"> & { title?: string } {
  const { representations, title } = createMarkdownRepresentations({ baseUri, content, maxDepth: NORMALIZE_BUDGET.maxDepth, maxNodes: NORMALIZE_BUDGET.maxNodes, maxOutputBytes: NORMALIZE_BUDGET.maxOutputBytes, outputBudgetErrorCode: "MARKDOWN_TOO_LARGE", ...options });
  const reader = readerOf((schema) => representations.find((r) => r.schema === schema)?.content);
  return {
    ...(reader ? { reader } : {}),
    ...(title ? { title } : {}),
    markdown: representations.find((r) => r.schema === "agent.gfm.v1")!.content,
    plain: representations.find((r) => r.schema === "selection.text.v1")!.content,
    readingMinutes: readingMinutes(representations.find((r) => r.schema === "selection.text.v1")!.content),
    quality: { completeness: "declared_full", conformance: "conformant", identityConfidence: "derived", safety: "safe", warnings: [] },
    problems: [],
  };
}

export function titleFromHtml(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 64 * 1024));
  const match = /<title[^>]*>([^<]{1,300})<\/title>/i.exec(head);
  return match?.[1]?.replace(/\s+/g, " ").trim() || undefined;
}

export function degradedQuality(problems: NormalizationProblem[]) {
  return { completeness: "none" as const, conformance: "recoverable" as const, identityConfidence: "derived" as const, safety: "degraded_plaintext" as const, warnings: problems };
}
