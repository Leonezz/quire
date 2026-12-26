import { describe, expect, it } from "vitest";
import { contentDocumentSchema } from "../document";
import fixtures from "../fixtures/docs.json";
import { projectionSchema } from "../projection";
import { validateSemantics, walkContent } from "../semantic";
import { writeTypst } from "./typst";

const sample = (key: keyof typeof fixtures) => contentDocumentSchema.parse(fixtures[key]);

describe("static Typst projection", () => {
  it.each(Object.keys(fixtures) as (keyof typeof fixtures)[])("maps data and syntax separately for %s", (key) => {
    const doc = sample(key);
    const before = structuredClone(doc);
    const result = writeTypst(doc);
    expect(doc).toEqual(before);
    expect(result).toEqual(writeTypst(doc));
    const { text, projection } = result;
    expect(projectionSchema.parse(projection)).toEqual(projection);
    expect(projection.target).toBe("typst");
    expect(text).not.toMatch(/#(?:image|include|import|eval|read|plugin)\b|quire-figure:|example\.org\/assets\//u);
    const leaves = new Map<string, string>();
    walkContent(doc.body, (n) => {
      if (n.func === "text" || n.func === "raw") leaves.set(n.id, n.text);
    });
    const decisions = new Set(projection.decisions.map((d) => d.node));
    for (const block of doc.body) expect(decisions.has(block.id)).toBe(true);
    let cursor = 0;
    for (const { mode, inputs, output } of projection.map) {
      if (output.kind !== "text") throw new Error("Expected text mapping");
      const { unit, start, end } = output.range;
      expect(unit).toBe("utf16");
      expect(end).toBeLessThanOrEqual(text.length);
      if (mode === "object") continue;
      expect(start).toBe(cursor);
      cursor = end;
      if (mode !== "copy") continue;
      const { node, range } = inputs[0]!;
      expect(range?.unit).toBe("scalar");
      expect(text.slice(start, end)).toBe([...leaves.get(node)!].slice(range!.start, range!.end).join(""));
    }
    expect(cursor).toBe(text.length);
  });

  it("encodes authored strings and formula programs as literal data, including attempted string termination", () => {
    const doc = sample("math");
    const value = '😀") ] #panic("bad") // \\ #read("file")\n#import "@preview/example:1.0.0" $x$';
    doc.body.unshift({ func: "par", id: "intro", body: [{ func: "text", id: "payload", text: value }] });
    doc.body.push(
      { id: "external", func: "math.equation", block: true, agreement: "single",
        forms: [{ id: "expr", format: "typst-math", value }] },
      { id: "code", func: "raw", block: true, text: value, syntax: '#include "file"' },
      { id: "unknown", func: "q.ext", name: "x.test", version: 1, data: { payload: "secret" },
        fallback: [{ id: "safe", func: "par", body: [{ func: "text", id: "label", text: "Visible fallback" }] }] },
    );
    expect(validateSemantics(doc)).toEqual([]);
    const { text, projection } = writeTypst(doc, { title: value });
    expect(text).not.toMatch(/#panic|#read|#import|#include|secret|\$x\$/u);
    expect(text).toContain('😀\\") ] \\u{23}panic(\\"bad\\")');
    expect(text).toContain("\\u{24}x\\u{24}");
    expect(text).toContain('#text("Visible fallback")');
    expect(projection.state).toBe("partial");
    expect(projection.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(["FORM_CONFLICT", "FORM_LITERAL", "EXTENSION_FALLBACK"]),
    );
    const mappings = projection.map.filter((m) => m.inputs[0]?.node === "payload");
    const first = mappings[0]!;
    const second = mappings[1]!;
    expect(first).toMatchObject({ mode: "copy", inputs: [{ range: { start: 0, end: 1 } }] });
    expect(second).toMatchObject({ mode: "normalize", inputs: [{ range: { start: 1, end: 2 } }] });
    if (first.output.kind !== "text" || second.output.kind !== "text") throw new Error("Missing ranges");
    expect(text.slice(first.output.range.start, first.output.range.end)).toBe("😀");
    expect(text.slice(second.output.range.start, second.output.range.end)).toBe('\\"');
  });

  it("preserves grid geometry and marks unsupported header relationships", () => {
    const { text, projection } = writeTypst(sample("tab"));
    expect(text).toContain("#table(columns: 3,");
    expect(text).toContain("table.header(");
    expect(text).toContain("table.cell(x: 0, y: 1, colspan: 1, rowspan: 2)");
    expect(text.match(/table\.cell\(/gu)).toHaveLength(8);
    expect(projection.diagnostics.map((d) => d.code)).toContain("TABLE_STRUCTURE");
  });

  it("uses opaque local labels, explicit numbers and static media alternatives", () => {
    const mixed = writeTypst(sample("mix"));
    expect(mixed.text).toMatch(/#super\[#link\(<q\d+>\)\[/u);
    expect(mixed.text).toContain('#text("发音示例")');
    expect(mixed.projection.diagnostics.map((d) => d.code)).toContain("STATIC_MEDIA");
    const video = writeTypst(sample("vid"));
    expect(video.text).toContain('#text("[0:15] ")');
    expect(video.text).toContain('#text("[0:14] ")');
    expect(video.text).toContain('#text("[Image: 总线接线]")');
    expect(video.projection.diagnostics.map((d) => d.code)).toContain("STATIC_IMAGE");
    expect(writeTypst(sample("tech"), { title: "Unused external title" }).text).not.toContain("Unused external title");
  });
});
