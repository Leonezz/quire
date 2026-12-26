import { describe, expect, it } from "vitest";
import {
  contentDocumentSchema, type Block, type ContentDocument, type Inline, type Table,
} from "./document";
import docs from "./fixtures/docs.json";
import { isFigureUrl, isInlineImageUrl, isWebUrl, validateSemantics, walkContent } from "./semantic";

function documentWith(...body: Block[]): ContentDocument {
  return {
    schema: "content.document.v1", documentId: "example", revision: "r1", profiles: ["generic"],
    sources: [{ id: "source", kind: "html", retention: "reference", coverage: "full" }],
    meta: { id: "meta", extent: "full" }, body, resources: [], provenance: [],
    relations: [], assessments: [], diagnostics: [],
  };
}

describe("containment and reference semantics", () => {
  it("requires an explicit primary clock to reference a local audio or video resource", () => {
    const doc = documentWith();
    doc.meta.primaryMedia = "track";
    expect(validateSemantics(doc)).toContain("primary-media");
    doc.resources.push({
      id: "track", kind: "image",
      variants: [{ id: "variant", mime: "image/png", locator: { kind: "blob", key: "local" } }],
    });
    expect(validateSemantics(doc)).toContain("primary-media");
    doc.resources[0]!.kind = "audio";
    doc.resources[0]!.variants[0]!.mime = "audio/mp4";
    expect(validateSemantics(doc)).toEqual([]);
  });

  it("visits named slots in reading order, skipping opaque extension data", () => {
    const doc = contentDocumentSchema.parse(docs.tech);
    const extension = doc.body.at(-1)!;
    if (extension.func !== "q.ext") throw new Error("Expected an extension");
    extension.data = { func: "image", id: "title", source: "invalid" };
    const ids: string[] = [];
    walkContent(doc.body, (node) => ids.push(node.id));
    expect(ids.slice(-4)).toEqual(["wave", "em", "ex", "exT"]);
    expect(validateSemantics(doc)).toEqual([]);

    const paper = contentDocumentSchema.parse(docs.paper);
    const parents = new Map<string, string | undefined>();
    const register = ({ id }: { id: string }, parent: string | undefined) => parents.set(id, parent);
    walkContent(paper.body, register, register);
    expect([parents.get("stat"), parents.get("lt"), parents.get("v")]).toEqual(["md", "stat", "stat"]);
  });

  it("checks the ID namespace across metadata, structural records and resources", () => {
    const doc = contentDocumentSchema.parse(docs.paper);
    doc.resources[0]!.variants[0]!.id = "stat";
    expect(validateSemantics(doc)).toContain("duplicate-id");
    doc.meta.titleNode = "src";
    expect(validateSemantics(doc)).toContain("title-node");
  });

  it("allows mutual references but rejects nested interactive content even inside fallback slots", () => {
    const ref = (id: string, target: string): Inline =>
      ({ id, func: "ref", kind: "other", dest: { kind: "node", target }, body: [] });
    const first = ref("r1", "second");
    const doc = documentWith(
      { id: "first", func: "par", body: [first] },
      { id: "second", func: "par", body: [ref("r2", "first")] },
    );
    expect(validateSemantics(doc)).toEqual([]);
    if (first.func !== "ref") throw new Error("Expected a reference");
    first.body.push({
      id: "slot", func: "q.inline-ext", data: {}, name: "ui", version: 1,
      fallback: [ref("hidden", "second")],
    });
    expect(validateSemantics(doc)).toContain("link-in-link");
  });

  it("rejects broken evidence and diagnostics, even with valid field shapes", () => {
    const doc = contentDocumentSchema.parse(docs.paper);
    doc.provenance[0]!.loc = { kind: "bytes", start: 7, end: 7 };
    doc.assessments[0]!.evidence = ["md"];
    doc.diagnostics.push({ severity: "warning", stage: "normalize", code: "X", detail: "Test", evidence: ["title"] });
    expect(validateSemantics(doc)).toEqual(expect.arrayContaining(["source-range", "assessment", "diagnostic"]));
  });
});

describe("bounded logical tables", () => {
  function merged(id: string, rows: number, columns: number): Table {
    return {
      id, func: "table", rows, columns, headRows: 0, footRows: 0,
      cells: [{ id: id + ".first", func: "table.cell", x: 0, y: 0, colspan: columns, rowspan: rows, header: false, body: [] }],
    };
  }

  it("charges expanded area across tables and rejects unsafe dimensions before allocation", () => {
    const huge = merged("huge", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    expect(validateSemantics(documentWith(huge))).toContain("table-budget");
    const a = merged("a", 501, 1_000);
    const b = merged("b", 501, 1_000);
    expect(validateSemantics(documentWith(a))).toEqual([]);
    expect(validateSemantics(documentWith(a, b))).toContain("table-budget");
  });

  it("checks body group boundaries, footers and cell order separately from occupancy", () => {
    const table = merged("t", 3, 1);
    table.rowGroups = [{ id: "g", y: 1, rows: 1 }];
    expect(validateSemantics(documentWith(table))).toContain("cross-rowgroup");
    delete table.rowGroups;
    table.footRows = 1;
    expect(validateSemantics(documentWith(table))).toContain("cross-rowgroup");
    const first = table.cells[0]!;
    first.rowspan = 2;
    table.cells.unshift({ ...first, id: "last", y: 2, rowspan: 1, body: [] });
    expect(validateSemantics(documentWith(table))).toEqual(["cell-order"]);
  });

  it("validates long header chains without recursing through the graph", () => {
    const table = merged("headers", 1, 15_000);
    table.cells = Array.from({ length: table.columns }, (_, x) => ({
      id: "h" + x, func: "table.cell", x, y: 0, colspan: 1, rowspan: 1, header: true,
      headers: x + 1 < table.columns ? ["h" + (x + 1)] : [], body: [],
    }));
    expect(validateSemantics(documentWith(table))).toEqual([]);
    table.cells.at(-1)!.headers = ["h0"];
    expect(validateSemantics(documentWith(table))).toContain("header-cycle");
  });
});

describe("media, resources and destinations", () => {
  it("uses scalar offsets, half-open media intervals and independently checks time links", () => {
    const doc = contentDocumentSchema.parse(docs.vid);
    doc.relations = [{
      kind: "timed", from: "phrase", media: "video", startMs: 1, endMs: 60_000,
      range: { unit: "scalar", start: 1, end: 2 },
    }];
    expect(validateSemantics(doc)).toEqual([]);
    doc.relations.push({
      kind: "timed", from: "turn", media: "video", startMs: 2, endMs: 2,
      range: { unit: "scalar", start: 0, end: 1 },
    });
    expect(validateSemantics(doc)).toEqual(expect.arrayContaining(["local-range", "frame-time"]));
    doc.relations = [];
    doc.body.push({ func: "q.unresolved", id: "t", summary: "jump", dest: { kind: "moment", media: "video", atMs: 60_000 } });
    expect(validateSemantics(doc)).toEqual(["frame-time"]);
  });

  it("keeps figure and inline resources separate from actionable web destinations", () => {
    const figure = "quire-figure://8667175ac66aac06/1.png";
    const data = "data:image/png;base64,AAAA";
    expect(isFigureUrl(figure)).toBe(true);
    expect(isFigureUrl("quire-figure://8667175ac66aac06/0.png")).toBe(false);
    expect(isFigureUrl(figure + "?name=a")).toBe(false);
    expect(isInlineImageUrl(data)).toBe(true);
    expect(isInlineImageUrl("data:image/png;base64,A===")).toBe(false);
    expect(isWebUrl("https://example.org/图.png")).toBe(true);
    for (const url of [figure, data, "https://user@example.org", "https://example.org/\0", "https://[]", "https:///missing"]) {
      expect(isWebUrl(url)).toBe(false);
    }

    const doc = contentDocumentSchema.parse(docs.mail);
    const variant = doc.resources[0]!.variants[0]!;
    variant.mime = "image/png";
    variant.locator = { kind: "figure", url: figure };
    expect(validateSemantics(doc)).toEqual([]);
    variant.locator = { kind: "inline", data };
    expect(validateSemantics(doc)).toEqual([]);
    variant.mime = "image/svg+xml";
    expect(validateSemantics(doc)).toContain("resource");
    variant.locator = { kind: "part", source: "missing", part: "1.2" };
    expect(validateSemantics(doc)).toContain("resource");
    variant.locator.source = "src";
    expect(validateSemantics(doc)).toEqual([]);
  });
});
