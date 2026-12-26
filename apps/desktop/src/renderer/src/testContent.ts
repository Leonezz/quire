import { DOCUMENT_SCHEMA, type Block, type ContentDocument } from "@read/content";
import { sha256Hex } from "@read/content/identity";
import type { MaterialViewContent, MaterialViewId } from "../../shared/contracts";
import { prepareReaderOutput } from "../../shared/reader-output";

/** Build a fresh, independently revisioned document for desktop integration tests. */
export function readerFor(body: Block[], overrides: Partial<ContentDocument> = {}): NonNullable<MaterialViewContent["reader"]> {
  const doc: ContentDocument = {
    schema: DOCUMENT_SCHEMA, documentId: "test.document", revision: "r." + sha256Hex(JSON.stringify([body, overrides])),
    profiles: ["generic"], meta: { id: "meta", extent: "full" },
    sources: [{ id: "capture", kind: "generated", retention: "reference", coverage: "full" }],
    body, resources: [], provenance: [], relations: [], assessments: [], diagnostics: [], ...overrides,
  };
  return { schema: DOCUMENT_SCHEMA, payload: JSON.stringify(doc) };
}

export function readerText(text: string) {
  return readerFor(text ? [{ func: "par", id: "paragraph", body: [{ func: "text", id: "text", text }] }] : []);
}

/** Shared revision for quote jumps, note placement and report capture. */
export function highlightArticle() {
  return readerFor([
    { func: "heading", level: 2, id: "concepts", body: [{ func: "text", id: "c", text: "Concepts" }] },
    { func: "par", id: "overview", body: [
      { func: "text", id: "lead", text: "The API provides a mechanism for styling arbitrary text ranges on a document by using JavaScript." },
    ] },
    { func: "heading", level: 2, id: "usage", body: [{ func: "text", id: "u", text: "Usage" }] },
    { func: "par", id: "closing", body: [{ func: "text", id: "end", text: "More words follow here." }] },
  ]);
}

/** Capture a unique fixture passage through the same owner-bound index as the UI. */
export function anchorFor(reader: MaterialViewContent["reader"], materialId: string, quote: string, view: MaterialViewId = "web") {
  const output = prepareReaderOutput(reader, { owner: { kind: "material", materialId, view } });
  const host = output.ok && output.selections;
  const found = host && host.search(quote);
  const anchor = found && host && host.capture(found.ranges);
  if (!anchor) throw new Error("No unique test passage: " + quote);
  return anchor;
}
