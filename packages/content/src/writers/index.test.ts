import { describe, expect, it } from "vitest";
import { contentDocumentSchema, type Block, type ContentDocument, type Table } from "../document";
import fixtures from "../fixtures/docs.json";
import { projectionSchema } from "../projection";
import { validateSemantics, walkContent } from "../semantic";
import { TextWriterError, writeMarkdown, writePlainText, writeTypst, type TextOutput } from "./index";

function sample(key: keyof typeof fixtures) {
  return contentDocumentSchema.parse(fixtures[key]);
}

function document(body: Block[]): ContentDocument {
  return {
    schema: "content.document.v1", documentId: "doc", revision: "rev", profiles: ["generic"],
    sources: [{ id: "src", kind: "generated", coverage: "full", retention: "stored" }],
    meta: { id: "m", extent: "full" }, body,
    resources: [], relations: [], assessments: [], provenance: [], diagnostics: [],
  };
}

function verify(doc: ContentDocument, result: TextOutput) {
  const { text, projection } = result;
  expect(validateSemantics(doc)).toEqual([]);
  expect(projectionSchema.parse(projection)).toEqual(projection);
  expect(projection).toMatchObject({ documentId: doc.documentId, revision: doc.revision });
  const decisions = new Set(projection.decisions.map((d) => d.node));
  for (const n of doc.body) expect(decisions.has(n.id), n.id).toBe(true);
  const leaves = new Map<string, string>();
  walkContent(doc.body, (node) => {
    if (node.func === "text" || node.func === "raw") leaves.set(node.id, node.text);
  });
  let cursor = 0;
  for (const { mode, inputs, output } of projection.map) {
    if (output.kind !== "text") throw new Error("Wrong output target");
    const { start, end, unit } = output.range;
    expect(unit).toBe("utf16");
    expect(end).toBeLessThanOrEqual(text.length);
    if (mode === "object") continue;
    // Non-object slices cover the result, without gaps or overlapping syntax.
    expect(start).toBe(cursor);
    cursor = end;
    if (mode === "copy") {
      const { node, range } = inputs[0]!;
      const value = leaves.get(node)!;
      const source = range ? [...value].slice(range.start, range.end).join("") : value;
      expect(text.slice(start, end)).toEqual(source);
    }
  }
  expect(cursor).toBe(text.length);
}

describe("mapped Markdown and plain text", () => {
  it.each(Object.keys(fixtures) as (keyof typeof fixtures)[])("covers each character in %s with an auditable mapping", (key) => {
    const doc = sample(key);
    const before = structuredClone(doc);
    const md = writeMarkdown(doc);
    const plain = writePlainText(doc);
    verify(doc, md);
    verify(doc, plain);
    expect(md.projection.projectionId).not.toBe(plain.projection.projectionId);
    expect(md.projection.target).toBe("markdown");
    expect(plain.projection.target).toBe("plain");
    expect(writeMarkdown(doc)).toEqual(md);
    expect(doc).toEqual(before);
  });

  it("uses titleNode instead of comparing heading text and only adds an absent external title", () => {
    const doc = sample("tech");
    const md = writeMarkdown(doc, { title: "Different external title" });
    expect(md.text).toMatch(/^# 设备接线与检查\n\n/u);
    expect(md.text).not.toContain("Different external title");
    delete doc.meta.titleNode;
    expect(writeMarkdown(doc, { title: "设备接线与检查" }).text).toMatch(/^# 设备接线与检查\n\n# 设备接线与检查/u);
    expect(writePlainText(document([]), { title: "Title\none" }).text).toBe("Title one");
  });

  it("exports one TeX encoding for a paired formula and records the omitted representation", () => {
    const doc = document([{ id: "p", func: "par", body: [
      { id: "text", func: "text", text: "Width " },
      { id: "eq", func: "math.equation", block: false, agreement: "unverified", forms: [
        { id: "tree", format: "mathml", value: "<math><mn>4096</mn></math>" },
        { id: "tex", format: "tex", value: "4096" },
      ] },
    ] }]);
    for (const write of [writePlainText, writeMarkdown, writeTypst]) {
      const result = write(doc);
      verify(doc, result);
      expect(result.text.match(/4096/gu)).toHaveLength(1);
      expect(result.text).not.toMatch(/Unverified|<math/u);
      expect(result.projection.diagnostics).toContainEqual(expect.objectContaining({ code: "FORM_UNVERIFIED", node: "eq" }));
      expect(result.projection.decisions).toContainEqual({
        node: "tree", disposition: "suppressed", reason: "alternative-encoding",
      });
      expect(result.projection.map.some((m) => m.inputs[0]?.node === "tex")).toBe(true);
    }
    expect(writePlainText(doc).text).toBe("Width 4096");
    expect(writeMarkdown(doc).text).toBe("Width $4096$");
  });

  it("deduplicates only declared alternatives and maps scalar timing to UTF-16 without scanning captions", () => {
    const doc = sample("vid");
    const plain = writePlainText(doc);
    expect(plain.text).toBe("总线接线\n\nA😀B");
    const phrase = plain.projection.map.filter((m) => m.inputs[0]?.node === "phrase");
    expect(phrase).toMatchObject([
      { mode: "copy", inputs: [{ range: { unit: "scalar", start: 0, end: 2 } }], output: { range: { start: 6, end: 9 } } },
      { mode: "copy", inputs: [{ range: { unit: "scalar", start: 2, end: 3 } }], output: { range: { start: 9, end: 10 } } },
    ]);
    expect(plain.projection.map.find((m) => m.inputs[0]?.node === "turn")).toMatchObject({
      mode: "object", output: { range: { start: 6, end: 10 } },
    });
    expect(writeMarkdown(doc).text).toContain("[00:14] **讲者甲**: A😀B");
    expect(writeMarkdown(doc).text).toContain("![总线接线](https://example.org/assets/frame.jpg)\n\n*总线接线*");
    const next = writePlainText(sample("vid2"));
    expect(next.text).toBe("接线示意\n\nA😀\n\nB");
    expect(next.projection.projectionId).not.toBe(plain.projection.projectionId);
    doc.relations = doc.relations.filter((r) => r.kind !== "sameMeaning");
    expect(writePlainText(doc).text).toBe("总线接线\n\n总线接线\n\nA😀B");
    doc.relations = [];
    expect(writeMarkdown(doc).text).not.toContain("[00:14]");
  });

  it("retains GFM links, references, legends, footnotes, metadata, literal source and typed warnings", () => {
    expect(writeMarkdown(sample("mail")).text.match(/https:\/\/example\.org\/(?:download|share)\//gu)).toHaveLength(7);
    const fig = writeMarkdown(sample("fig"));
    expect(fig.text).toContain("[图 7](#q-result)");
    expect(fig.text).toContain('<a id="q-result"></a>');
    expect(fig.text).toContain("[![实验组曲线](https://example.org/assets/pa.png)](https://example.org/assets/pa.csv)");
    expect(fig.text).toContain("图 7 *两组在相同温度下的响应*\n\n作者提供");
    expect(writeMarkdown(sample("paper")).text).toContain("**审稿状态**: 待复核");
    const mixed = writeMarkdown(sample("mix"));
    expect(mixed.text).toContain("[^1]");
    expect(mixed.text).toContain("[^1]: 注释正文。");
    expect(mixed.text).toContain("<ruby>重<rt>chóng</rt></ruby>");
    expect(mixed.text).toContain("$x_i$");
    expect(mixed.text).toContain("毫秒");
    expect(mixed.text).toContain("https://example.org/live");
    expect(mixed.projection.state).toBe("partial");
    const tech = writeMarkdown(sample("tech"));
    expect(tech.text).toContain("> [!WARNING]\n> 先断开电源。");
    expect(tech.text).toContain("3. [x] 准备。\n9. [ ] 测试。");
    expect(tech.text).toContain('\x60\x60\x60js\n  print("Loading…");\n\n\x60\x60\x60');
    expect(tech.text).toContain("[查看双通道示波器原图](https://example.org/scope)");
    expect(tech.projection.diagnostics.map((d) => d.code)).toContain("EXTENSION_FALLBACK");
    const math = writeMarkdown(sample("math"));
    expect(math.text).toContain("$$\nx^2\n$$");
    expect(math.text).toContain("\x60\x60\x60mathml\n<math");
    expect(math.projection.diagnostics.map((d) => d.code)).toContain("FORM_CONFLICT");
  });

  it("escapes literal labels, non-link markup, titles, destinations and variable-width code fences", () => {
    const doc = document([
      { id: "p", func: "par", body: [
        { id: "t", func: "text", text: "# fake\n[click](url) <script> **literal** " },
        { id: "l", func: "link", purpose: "navigate", name: "Chart", title: 'Chart "2"',
          body: [{ id: "lt", func: "text", text: "[A] B" }],
          dest: { kind: "url", url: "https://example.org/path(a)[x]?q=1%20m&y=b" } },
        { id: "i", func: "raw", block: false, text: "\x60a\x60" },
      ] },
      { id: "c", func: "raw", block: true, text: "  \x60\x60\x60\n\n", syntax: "js", info: "\x60\nheader" },
    ]);
    const md = writeMarkdown(doc);
    verify(doc, md);
    expect(md.text).toContain("\\# fake\n\\[click\\](url) \\<script\\> \\*\\*literal\\*\\* ");
    expect(md.text).toContain('[\\[A\\] B](https://example.org/path%28a%29%5Bx%5D?q=1%20m&y=b "Chart \\"2\\"")');
    expect(md.text).toContain("\x60\x60 \x60a\x60 \x60\x60");
    expect(md.text).toContain("\x60\x60\x60\x60js   header\n  \x60\x60\x60\n\n\x60\x60\x60\x60");
    expect(writePlainText(doc).text.endsWith("  \x60\x60\x60\n\n")).toBe(true);
  });

  it("keeps edge spaces outside GFM delimiters without inventing or dropping source characters", () => {
    const doc = document([{ func: "par", id: "p", body: [
      { func: "text", id: "a", text: "We are " },
      { func: "strong", id: "b", body: [{ func: "text", id: "count", text: "5,613 " }] },
      { func: "text", id: "c", text: "Rustaceans" },
      { func: "emph", id: "blank", body: [{ func: "text", id: "d", text: "  " }] },
      { func: "strong", id: "s", body: [
        { func: "text", id: "e", text: " " },
        { func: "emph", id: "i", body: [{ func: "text", id: "f", text: " 😀x " }] },
        { func: "text", id: "g", text: " " },
      ] },
      { func: "strike", id: "h", body: [{ func: "text", id: "j", text: " old " }] },
    ] }]);
    const md = writeMarkdown(doc);
    verify(doc, md);
    expect(md.text).toBe("We are **5,613** Rustaceans    ***😀x***   ~~old~~ ");
    expect(writePlainText(doc).text).toBe("We are 5,613 Rustaceans    😀x   old ");
    expect(md.projection.map.filter((m) => m.inputs[0]?.node === "count")).toMatchObject([
      { mode: "copy", inputs: [{ range: { start: 0, end: 5 } }], output: { range: { start: 9, end: 14 } } },
      { mode: "copy", inputs: [{ range: { start: 5, end: 6 } }], output: { range: { start: 16, end: 17 } } },
    ]);
    expect(md.projection.map.filter((m) => m.inputs[0]?.node === "f")).toMatchObject([
      { inputs: [{ range: { start: 0, end: 1 } }] },
      { inputs: [{ range: { start: 1, end: 3 } }] },
      { inputs: [{ range: { start: 3, end: 4 } }] },
    ]);
  });

  it("does not expose storage keys, MIME payloads, or local figures without opt-in", () => {
    const doc = sample("mail");
    const variant = doc.resources[0]!.variants[0]!;
    variant.locator = { kind: "blob", key: "sensitive-blob" };
    const result = writeMarkdown(doc);
    expect(JSON.stringify(result)).not.toContain("sensitive-blob");
    expect(result.text).toContain("[Facebook](https://example.org/share/0)");
    expect(result.projection.diagnostics.map((d) => d.code)).toContain("IMAGE_FALLBACK");
    const local = "quire-figure://0123456789abcdef/1.png";
    variant.mime = "image/png";
    variant.locator = { kind: "figure", url: local };
    expect(writeMarkdown(doc).text).not.toContain(local);
    expect(writeMarkdown(doc, { includeFigures: true }).text).toContain(local);
    variant.locator = { kind: "inline", data: "data:image/png;base64,AAAA" };
    expect(writeMarkdown(doc, { includeFigures: true }).text).not.toContain("base64");
  });

  it("preserves typed algorithm indentation, and keeps quote markers literal inside nested lists", () => {
    const doc = document([
      { func: "q.group", purpose: "algorithm", id: "g", body: [
        { func: "par", id: "l1", role: "algorithm-line", numberText: "1:", indent: 0,
          body: [{ func: "text", id: "a1", text: "initialise" }] },
        { func: "par", id: "l2", role: "algorithm-line", numberText: "2:", indent: 2,
          body: [{ func: "text", id: "a2", text: "step " }, { func: "math.equation", id: "eq", block: false,
            agreement: "single", forms: [{ id: "f1", format: "tex", value: "x_t" }] }] },
      ] },
      { func: "list", id: "ls", items: [{ func: "list.item", id: "li", body: [
        { func: "quote", id: "q", block: true, body: [{ func: "par", id: "p",
          body: [{ func: "text", id: "t", text: "[!WARNING] 00:15\nsecond 😀" }] }] },
      ] }] },
    ]);
    const md = writeMarkdown(doc);
    verify(doc, md);
    expect(md.text).toContain("> 1: initialise\n> 2:     step $x_t$");
    expect(md.text).toContain("- > \\[!WARNING\\] 00:15\n  > second 😀");
    expect(writePlainText(doc).text).toContain("2:     step x_t");
  });
});

describe("logical table output", () => {
  it("expands rowspans without shifting a value into its row header", () => {
    const doc = sample("tab");
    for (const result of [writeMarkdown(doc), writePlainText(doc)]) {
      expect(result.text).toContain("A | V1 | 3W");
      expect(result.text).toContain("A | V2 | 2W");
      expect(result.projection.diagnostics.map((d) => d.code)).toContain("TABLE_EXPANDED");
      const repeated = result.projection.map.find((m) => m.mode === "expand" && m.inputs[0]?.node === "a")!;
      if (repeated.output.kind !== "text") throw new Error("Missing cell position");
      const { start, end } = repeated.output.range;
      expect(result.text.slice(start, end)).toBe("A");
      expect(result.text.indexOf("A | V2")).toBe(start);
    }
  });

  it("keeps empty cells, both span axes, column alignment and escaped pipes", () => {
    const grid: Table = {
      func: "table", id: "table", columns: 3, rows: 2, headRows: 0, footRows: 0,
      cells: [
        { func: "table.cell", x: 0, y: 0, id: "a", header: false, rowspan: 2, colspan: 2, align: "center",
          body: [{ func: "par", id: "p", body: [{ func: "text", id: "e", text: "a|b" }] }] },
        { func: "table.cell", x: 2, y: 0, id: "b", header: false, rowspan: 1, colspan: 1, align: "right", body: [] },
        { func: "table.cell", x: 2, y: 1, id: "c", header: false, rowspan: 1, colspan: 1,
          body: [{ func: "par", id: "q", body: [{ func: "text", id: "v", text: "V" }] }] },
      ],
    };
    const doc = document([grid]);
    const result = writeMarkdown(doc);
    verify(doc, result);
    expect(result.text).toBe("|  |  |  |\n| :---: | :---: | ---: |\n| a\\|b | a\\|b |  |\n| a\\|b | a\\|b | V |");
    expect(result.projection.map.filter((m) => m.mode === "expand")).toHaveLength(3);
    grid.rows = 1_000_000;
    expect(() => writePlainText(doc)).toThrow(TextWriterError);
  });
});
