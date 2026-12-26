import {
  DOCUMENT_SCHEMA, decodeDocument, isWebUrl,
  type Block, type Confidence, type ContentDocument, type Evidence, type Meta, type Profile,
  type Resource, type ResourceVariant, type Source, type SourceLoc, type Text,
} from "@read/content";
import { sha256Hex } from "./sha256";

export interface SourceInput {
  kind: Source["kind"];
  raw: string;
  /** The durable feed entry, message, page or media identity when supplied by the capture host. */
  sourceId?: string;
  baseUri?: string;
  profile?: Profile;
  extent?: Meta["extent"];
  coverage?: Source["coverage"];
  lang?: string;
}

export function revisionOf(doc: ContentDocument): string {
  return "r." + sha256Hex(JSON.stringify({ ...doc, revision: "" }));
}

/** A capture owns one draft. Local record IDs are opaque, scoped to the immutable
 * revision and never used to guess correspondence with a previous capture. */
export class ContentDraft {
  readonly doc: ContentDocument;
  private serial = 0;
  private readonly namespace: string;
  private readonly media = new Map<string, string>();

  constructor(input: SourceInput) {
    const snapshot = "sha256:" + sha256Hex(input.raw);
    const canonical = input.baseUri && isWebUrl(input.baseUri) ? input.baseUri : undefined;
    const identity = input.sourceId || (input.kind === "html" ? canonical : undefined) || snapshot;
    const extent = input.extent ?? "unknown";
    this.namespace = snapshot.slice(7, 17);
    this.doc = {
      schema: DOCUMENT_SCHEMA, documentId: "d." + sha256Hex((input.sourceId ? "source" : input.kind) + "\0" + identity),
      revision: "", profiles: [input.profile ?? "generic"],
      ...(input.lang ? { lang: input.lang } : {}),
      meta: { id: "meta", extent, ...(canonical ? { canonical } : {}) },
      sources: [{
        id: "capture", kind: input.kind, retention: "reference", snapshot,
        coverage: input.coverage ?? "unknown",
      }],
      resources: [], body: [], relations: [], provenance: [], assessments: [], diagnostics: [],
    };
  }

  id(prefix = "n"): string {
    return prefix + "." + this.namespace + "." + (++this.serial).toString(36);
  }

  text(text: string): Text {
    return { id: this.id(), func: "text", text };
  }

  resource(kind: Resource["kind"], variants: Omit<ResourceVariant, "id">[], key?: string): string {
    const known = key && this.media.get(key);
    if (known) return known;
    const id = this.id("r");
    this.doc.resources.push({ id, kind, variants: variants.map((variant) => ({ id: this.id("v"), ...variant })) });
    if (key) this.media.set(key, id);
    return id;
  }

  record(loc: SourceLoc, targets: string[], outcome: Evidence["outcome"] = "mapped", reason?: string) {
    const id = this.id("e");
    this.doc.provenance.push({ id, source: "capture", loc, targets, outcome, ...(reason ? { reason } : {}) });
    return id;
  }

  assess(node: string, field: string, by: string, loc: SourceLoc, confidence: Confidence = "high") {
    const evidence = [this.record(loc, [node])];
    this.doc.assessments.push({ node, field, by, method: "rule", confidence, evidence });
  }

  finish(body: Block[], budgetError = "SOURCE_REPRESENTATION_BUDGET_EXCEEDED"): ContentDocument {
    this.doc.body = body;
    this.doc.revision = revisionOf(this.doc);
    const checked = decodeDocument(this.doc);
    if (!checked.ok) {
      if (checked.stage === "budget") throw new Error(budgetError);
      throw new Error("SOURCE_SAFE_REPRESENTATION_MISSING", { cause: checked.errors });
    }
    return checked.value;
  }
}
