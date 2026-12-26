import { DOCUMENT_SCHEMA, writeMarkdown, writePlainText, type Block, type ContentDocument, type XRef } from "@read/content";
import { sha256Hex } from "@read/content/identity";
import type { MaterialMeta, MaterialRecord } from "../../shared/contracts";

// What the demo agent's "rebuild" produced: the artifact records it wrote and which material each
// rebuilt, in localStorage — so the Library row, the reader banner and the Info panel can follow
// a rebuild without the engine. Cleared with the key.

const REBUILT_KEY = "read:preview-rebuilt";
const HEX = "0123456789abcdef";

interface RebuiltState { artifacts: MaterialRecord[]; rebuiltAs: Record<string, string> }

function load(): RebuiltState {
  const raw = localStorage.getItem(REBUILT_KEY);
  if (!raw) return { artifacts: [], rebuiltAs: {} };
  try { return JSON.parse(raw) as RebuiltState; }
  catch (error) { throw new Error(`Preview rebuild state unreadable (${(error as Error).message}); clear localStorage key ${REBUILT_KEY}.`, { cause: error }); }
}
function save(state: RebuiltState) { localStorage.setItem(REBUILT_KEY, JSON.stringify(state)); }

/** A fresh 16-hex id, the shape the engine gives materials (citation pills only recognise that shape). */
export function newMaterialId(): string {
  return Array.from({ length: 16 }, () => HEX[Math.floor(Math.random() * HEX.length)]).join("");
}

export function rebuiltArtifacts(): MaterialRecord[] { return load().artifacts; }
export function rebuiltAsOf(materialId: string): string | undefined { return load().rebuiltAs[materialId]; }

/** Generate the document and both text exports when the demo agent writes an artifact. */
export function previewArtifactContent(id: string, body: Block[]): Pick<MaterialRecord, "reader" | "plain" | "markdown"> {
  const doc: ContentDocument = {
    schema: DOCUMENT_SCHEMA, documentId: "preview." + id, revision: "r." + sha256Hex(JSON.stringify(body)),
    profiles: ["generic"], meta: { id: "meta", extent: "full", workKind: "artifact" }, body,
    sources: [{ id: "demo", kind: "generated", retention: "reference", coverage: "full" }],
    resources: [], provenance: [], relations: [], assessments: [], diagnostics: [],
  };
  return {
    reader: { schema: DOCUMENT_SCHEMA, payload: JSON.stringify(doc) },
    markdown: writeMarkdown(doc).text,
    plain: writePlainText(doc).text,
  };
}

export function previewReference(id: string, materialId: string, number: number): XRef {
  return {
    func: "ref", id, kind: "material", dest: { kind: "material", materialId }, numberText: String(number),
    body: [{ func: "text", id: id + ".label", text: "[" + number + "]" }],
  };
}

/** The demo rebuild uses the capture's text export and links the source as an explicit material reference. */
export function rebuiltArtifactOf(material: MaterialRecord): MaterialRecord {
  const id = newMaterialId();
  const paragraphs = (material.plain ?? "").split(/\n{2,}/u).filter((text) => text.trim());
  const body: Block[] = [
    { id: "source", func: "par", body: [
      { id: "source-text", func: "text", text: "Rebuilt by the agent from the captured page " },
      previewReference("source-ref", material.id, 1),
      { id: "source-stop", func: "text", text: "." },
    ] },
    ...paragraphs.map<Block>((text, n) => ({
      id: "p" + n, func: "par", body: [{ id: "t" + n, func: "text", text }],
    })),
  ];
  const fetchedAt = new Date().toISOString();
  const extracted: MaterialMeta = { kind: "note", title: `${material.title} (rebuilt)`, date: fetchedAt.slice(0, 10) };
  return {
    id,
    url: `agent://artifact/${id}`,
    finalUrl: `agent://artifact/${id}`,
    title: `${material.title} (rebuilt)`,
    fetchedAt,
    readingMinutes: Math.max(1, material.readingMinutes),
    origin: "agent",
    mediaType: "text/markdown",
    views: [{ id: "markdown", label: "Markdown", url: `agent://artifact/${id}`, mediaType: "text/markdown", status: "ready" }],
    primaryView: "markdown",
    readyViews: ["markdown"],
    quality: { completeness: "declared_full", conformance: "conformant", identityConfidence: "strong", safety: "safe", warnings: [] },
    lineage: [material.id],
    tags: [],
    kind: "note",
    extracted,
    meta: extracted,
    ...previewArtifactContent(id, body),
    problems: [],
  };
}

export function recordRebuild(materialId: string, artifact: MaterialRecord) {
  const state = load();
  save({ artifacts: [...state.artifacts, artifact], rebuiltAs: { ...state.rebuiltAs, [materialId]: artifact.id } });
}
