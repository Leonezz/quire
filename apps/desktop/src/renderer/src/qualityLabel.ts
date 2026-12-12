import type { MaterialRecord, MaterialViewContent } from "../../shared/contracts";
import { fileFormat } from "./format";

/** The toolbar's quality / format pill: what the reader is looking at and whether it reads badly (`low` tints it orange). */
export interface QualityBadge { text: string; low: boolean }

/**
 * The pill for one view of a material: the PDF's text layer, the text view's reflow report, the agent's own
 * writing, or the web extraction's quality. The feedback sheet reuses it as the "quality" line of a report.
 */
export function qualityLabel(material: Pick<MaterialRecord, "origin" | "media" | "mediaType" | "extraction">, content: Pick<MaterialViewContent, "quality" | "view" | "report" | "pdf">): QualityBadge {
  const q = content.quality;
  if (content.view === "pdf") return content.pdf?.textLayer === "absent" ? { text: "scanned PDF", low: true } : { text: "PDF", low: false };
  if (content.view === "text") return { text: "reflowed from PDF", low: (content.report?.degradedPages.length ?? 0) > 0 };
  if (content.view === "shownotes") {
    return material.media?.transcriptOrigin === "absent"
      ? { text: "show notes only", low: false }
      : { text: "show notes", low: false };
  }
  if (content.view === "transcript" && material.media) {
    switch (material.media.transcriptOrigin) {
      case "official": return { text: "publisher transcript", low: false };
      case "captions": return { text: "captions", low: false };
      case "auto_captions": return { text: "auto captions", low: true };
      case "local_asr": return { text: "local whisper", low: false };
      case "cloud_asr": return { text: "cloud transcript", low: false };
      case "agent_refined": return { text: "refined by agent", low: false };
      case "absent": return { text: "show notes only", low: false };
    }
  }
  if (material.origin === "agent") return { text: "written by the agent", low: false };
  if (q.safety === "degraded_plaintext") return { text: "plain text only", low: true };
  if (q.completeness === "summary") return { text: "summary only", low: true };
  if (q.warnings.some((warning) => warning.code === "SOURCE_EMBEDDED_CONTENT_OMITTED")) {
    return { text: "embedded media missing", low: true };
  }
  if (material.origin === "file") {
    const format = fileFormat(material.mediaType);
    return q.conformance === "conformant" ? { text: format, low: false } : { text: `${format} · partial`, low: true };
  }
  if (material.extraction) {
    switch (material.extraction.origin) {
      case "platform_adapter": return { text: "platform extract", low: false };
      case "learned_recipe": return { text: "site rule extract", low: false };
      case "agent_recipe":
      case "agent_blocks":
      case "agent_payload":
      case "agent_markdown":
        return { text: "extracted by agent", low: false };
      case "generic_fallback":
        return { text: "unverified extract", low: true };
    }
  }
  if (q.conformance === "recoverable") return { text: "web extract · partial", low: true };
  if (material.origin === "email") return { text: "email full text", low: false };
  return { text: material.origin === "feed" ? "feed full text" : "web extract", low: false };
}
