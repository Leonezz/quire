import { describe, expect, it } from "vitest";
import {
  alignmentSchema, compileReaderPlan, contentDocumentSchema, validateReaderPlan, validateReaderProjection, validateSemantics,
  type Binding, type ContentDocument, type ContentLocator, type Inline, type ReaderOptions,
} from "./index";
import { createReaderLocatorIndex, parseLocator, serializeLocator } from "./locator";
import docs from "./fixtures/docs.json";
import examples from "./fixtures/protocols.json";

const owner: Binding = { kind: "material", materialId: "0011223344556677", view: "transcript" };
const old = parseLocator(examples.locator)!;
const aligned = alignmentSchema.parse(examples.alignment);

const text = (id: string, value: string): Inline => ({ id, func: "text", text: value });
function article(body: Inline[], revision = "v1"): ContentDocument {
  return contentDocumentSchema.parse({
    schema: "content.document.v1", documentId: "article", revision, profiles: ["generic"],
    meta: { id: "meta", extent: "full" }, sources: [{ id: "s", kind: "plain", coverage: "full", retention: "stored" }],
    body: [{ func: "par", id: "p", body }], resources: [], provenance: [], assessments: [], relations: [], diagnostics: [],
  });
}

function subject(doc: ContentDocument, binding: Binding = owner, options: ReaderOptions = {}) {
  const { plan, projection, bindings } = compileReaderPlan(doc, options);
  expect(validateSemantics(doc)).toEqual([]);
  expect(validateReaderPlan(plan)).toEqual([]);
  expect(validateReaderProjection(doc, plan, projection, bindings, options)).toEqual([]);
  const build = () => createReaderLocatorIndex(doc, plan, projection, binding);
  const row = (node: string) => projection.map.find((m) => m.inputs[0]?.node === node && m.mode === "copy")!;
  const op = (node: string) => {
    const target = row(node).output;
    if (target.kind !== "node") throw new Error("Missing reader operation");
    return target.path;
  };
  const range = (node: string, start: number, end: number) => ({ op: op(node), start, end });
  return { plan, projection, build, row, op, range, index: build() };
}

describe("reader locator index", () => {
  it.each(Object.keys(docs) as (keyof typeof docs)[])("round-trips every copied text op and rejects other text in %s", (name) => {
    const { plan, projection, index } = subject(contentDocumentSchema.parse(docs[name]));
    const modes = new Map(projection.map.flatMap(({ output, mode }) => output.kind === "node" ? [[output.path, mode] as const] : []));
    const copies = new Map(plan.copy.map((c) => [c.id, c.value]));
    for (const operation of plan.ops) {
      if (operation.op !== "text") continue;
      const value = copies.get(operation.copy)!;
      const ranges = [{ op: operation.id, start: 0, end: value.length }];
      const locator = index.locate(ranges);
      if (!value || modes.get(operation.id) !== "copy") expect(locator).toBeUndefined();
      else {
        expect(locator?.quote.exact).toBe(value);
        expect(index.resolve(locator!)).toMatchObject({ status: "exact", ranges });
      }
    }
  });

  it("converts the actual transcript cue in both directions without splitting a surrogate pair", () => {
    const { plan, index, range } = subject(contentDocumentSchema.parse(docs.vid));
    const cue = plan.cues.find((c) => c.utf16)!;
    const at = { op: cue.target, ...cue.utf16! };
    expect(at).toEqual(range("phrase", 3, 4));
    const { fallback, ...expected } = old;
    expect(fallback).toBeDefined();
    expect(index.locate([at])).toEqual(expected);
    expect(index.resolve(old)).toEqual({ status: "exact", locator: old, ranges: [at] });
    expect(index.locate([range("phrase", 1, 3)])?.quote.exact).toBe("😀");
    expect(index.locate([range("phrase", 0, 1), range("phrase", 1, 3), at])?.targets)
      .toEqual([{ node: "phrase", range: { unit: "scalar", start: 0, end: 3 } }]);
    for (const [a, b] of [[1, 2], [2, 3], [1, 1], [3, 2], [0, 1.5], [-1, 1], [1, 5], [0, NaN]] as const) {
      expect(index.locate([range("phrase", a, b)])).toBeUndefined();
    }
    expect(index.locate([])).toBeUndefined();
    expect(index.locate([{ op: "not-an-op", start: 0, end: 1 }])).toBeUndefined();
  });

  it("keeps exact whitespace, combining marks and inline raw text across source nodes", () => {
    const { range, index } = subject(article([
      text("a", "x😀 "), { id: "bold", func: "strong", body: [text("b", "e\u0301")] },
      { id: "c", func: "raw", text: "  z()", block: false },
    ]));
    const ranges = [range("a", 1, 4), range("b", 0, 2), range("c", 0, 3)];
    const locator = index.locate(ranges)!;
    expect(locator.quote).toEqual({ prefix: "x", exact: "😀 e\u0301  z", suffix: "()" });
    expect(locator.targets).toEqual([
      { node: "a", range: { unit: "scalar", start: 1, end: 3 } },
      { node: "b", range: { unit: "scalar", start: 0, end: 2 } },
      { node: "c", range: { unit: "scalar", start: 0, end: 3 } },
    ]);
    expect(index.resolve(locator)).toEqual({ status: "exact", ranges, locator });
    expect(index.locate([ranges[0]!, ranges[2]!])).toBeUndefined();
    expect(index.locate([...ranges].reverse())).toBeUndefined();
    expect(index.locate([range("b", 0, 2), range("b", 1, 2)])).toBeUndefined();
    expect(index.resolve({ ...locator, targets: [locator.targets[1]!, locator.targets[0]!] })).toEqual({ status: "unresolved" });
  });

  it("can invert one leaf split between distinct text ops under the explicit range grammar", () => {
    const { plan, projection, build, op, row } = subject(article([text("a", "A😀BC")]));
    const first = op("a");
    const operation = plan.ops.find((o) => o.id === first)!;
    const parent = plan.ops.find((o) => "children" in o && o.children.includes(first))!;
    if (operation.op !== "text" || parent.op !== "box") throw new Error("Missing paragraph");
    plan.copy.find((c) => c.id === operation.copy)!.value = "A😀";
    row("a").inputs[0]!.range = { unit: "scalar", start: 0, end: 2 };
    plan.ops.push({ id: "second", op: "text", copy: "other" });
    plan.copy.push({ id: "other", value: "BC" });
    parent.children.push("second");
    const next = { node: "a", range: { unit: "scalar" as const, start: 2, end: 4 } };
    projection.map.push({ inputs: [next], output: { kind: "node", path: "second" }, mode: "copy" });
    expect(validateReaderPlan(plan)).toEqual([]);
    // Today's compiler emits whole ops. Exercise the locator's explicit split case separately.
    const index = build();
    const ranges = [{ op: first, start: 1, end: 3 }, { op: "second", start: 0, end: 1 }];
    const locator = index.locate(ranges)!;
    expect(locator.targets).toEqual([{ node: "a", range: { unit: "scalar", start: 1, end: 3 } }]);
    expect(index.resolve(locator)).toEqual({ status: "exact", ranges, locator });
    next.range.start = 3;
    expect(build().locate(ranges)).toBeUndefined();
  });

  it("rejects generated, rewritten, unowned and ambiguous text even if it looks identical", () => {
    const base = article([text("a", "ab"), text("b", "cd"), text("c", "ef")]);
    for (const mode of ["generated", "normalize", "expand", "object", "approximate"] as const) {
      const { build, range, row } = subject(base);
      const b = range("b", 0, 2);
      const mapping = row("b");
      mapping.mode = mode;
      if (mode === "generated") mapping.inputs = [];
      const index = build();
      expect(index.locate([b])).toBeUndefined();
      expect(index.locate([range("a", 0, 2), range("c", 0, 2)])).toBeUndefined();
      expect(index.locateQuote("abef")).toEqual({ status: "unresolved" });
    }
    const { plan, build, projection, range, row } = subject(base);
    const b = range("b", 0, 2);
    const original = row("b");
    const copy = plan.copy.find((c) => c.value === "cd")!;
    copy.value = "CD";
    expect(build().locate([b])).toBeUndefined();
    copy.value = "cd";
    projection.map.push(structuredClone(original));
    expect(build().locate([b])).toBeUndefined();
    projection.map = projection.map.filter((m) => m.output.kind !== "node" || m.output.path !== b.op);
    expect(build().locate([b])).toBeUndefined();
  });

  it("does not claim the unmatched edges of a partially mapped text op", () => {
    const { plan, build, range, row } = subject(article([text("a", "😀B")]));
    const copy = plan.copy.find((c) => c.value === "😀B")!;
    const target = row("a").output;
    if (target.kind !== "node") throw new Error("Missing text op");
    copy.value = "[😀B]";
    target.range = { unit: "utf16", start: 1, end: 4 };
    const index = build();
    const full = index.locate([range("a", 1, 4)])!;
    expect(full.quote).toEqual({ prefix: "", exact: "😀B", suffix: "" });
    expect(index.locate([range("a", 0, 4)])).toBeUndefined();
    expect(index.locate([range("a", 2, 4)])).toBeUndefined();
    expect(index.locate([range("a", 1, 5)])).toBeUndefined();
    expect(index.resolve(full)).toMatchObject({ status: "exact", ranges: [range("a", 1, 4)] });
  });

  it("does not carry cached offsets between materials, items, views, revisions or projection policies", () => {
    const doc = contentDocumentSchema.parse(docs.vid);
    const { index, build, projection } = subject(doc);
    const keys = new Set([index.cacheKey]);
    for (const other of [
      { ...owner, materialId: "different" }, { ...owner, view: "web" }, { kind: "item", itemId: owner.materialId },
    ] as const) {
      const different = subject(doc, other).index;
      expect(different.resolve(old)).toEqual({ status: "unresolved" });
      keys.add(different.cacheKey);
    }
    keys.add(subject(doc, owner, { policy: "full" }).index.cacheKey);
    keys.add(subject({ ...doc, revision: "next" }).index.cacheKey);
    expect(keys.size).toBe(6);
    expect(index.resolve({ ...old, context: { ...old.context, documentId: "other" } })).toEqual({ status: "unresolved" });
    projection.outputIdentity += "-different";
    expect(() => build()).toThrow(/identit/);
  });
});

describe("explicit citation search", () => {
  it("accepts only whitespace variation and returns original text, scalar ranges and UTF-16 offsets", () => {
    const { range, index } = subject(article([text("a", "x   😀 \t"), text("b", "\r\n原文\u00a0 end")]));
    const match = index.locateQuote("  😀\n原文 end ");
    expect(match).toMatchObject({
      status: "exact", ranges: [range("a", 4, 8), range("b", 0, 9)],
      locator: { quote: { exact: "😀 \t\r\n原文\u00a0 end" }, targets: [
        { node: "a", range: { start: 4, end: 7 } }, { node: "b", range: { start: 0, end: 9 } },
      ] },
    });
    if (match.status === "exact") expect(index.resolve(match.locator)).toEqual(match);
    for (const value of ["😀原文 end", "😀 原文 End", "😀 原文 …", " \r\n", "\uDE00", "x".repeat(20_001)]) {
      expect(index.locateQuote(value)).toEqual({ status: "unresolved" });
    }
  });

  it("refuses repeated citations even when one candidate is a literal match or the matches overlap", () => {
    const { index } = subject(article([text("a", "a b, a\n b, aaaa")]));
    expect(index.locateQuote("a b")).toEqual({ status: "ambiguous" });
    expect(index.locateQuote("aaa")).toEqual({ status: "ambiguous" });
    expect(index.locateQuote("a b, a b")).toMatchObject({ status: "exact", locator: { quote: { exact: "a b, a\n b" } } });
  });
});

describe("revision resolution", () => {
  it("uses explicit source ranges across a split and never guesses after a non-exact decision", () => {
    const { index, range } = subject(contentDocumentSchema.parse(docs.vid2));
    const moved = index.resolve(old, aligned);
    expect(moved).toMatchObject({
      status: "exact", ranges: [range("phraseNew", 0, 1)],
      locator: { context: aligned.to, targets: aligned.links[0]!.targets, quote: { exact: "B" } },
    });
    if (moved.status === "exact") expect(moved.locator).not.toHaveProperty("fallback");
    expect(index.resolve(old).status).toBe("exact"); // the context alone would also be unique
    const link = aligned.links[0]!;
    for (const status of ["approximate", "ambiguous", "unresolved"] as const) {
      const decision = { ...link, status, targets: status === "unresolved" ? [] : link.targets };
      expect(index.resolve(old, { ...aligned, links: [decision] })).toEqual({ status });
    }
    expect(index.resolve(old, { ...aligned, links: [link, link] })).toEqual({ status: "ambiguous" });
    expect(index.resolve(old, { ...aligned, from: aligned.to })).toEqual({ status: "unresolved" });
    expect(index.resolve(old, { ...aligned, to: aligned.from })).toEqual({ status: "unresolved" });
    expect(index.resolve(old, { ...aligned, links: [{ ...link, source: [{ node: "phrase" }] }] })).toEqual({ status: "unresolved" });
    expect(index.resolve(old, { ...aligned, links: [{ ...link, targets: [{ node: "phraseLead", range: { unit: "scalar", start: 0, end: 1 } }] }] })).toEqual({ status: "unresolved" });
  });

  it("repositions only a unique, literal quote WITH context, including overlapping candidates", () => {
    const source = subject(article([text("a", "left 😀 right")]));
    const locator = source.index.locate([source.range("a", 5, 7)])!;
    const target = subject(article([text("a", "🙂 left "), text("b", "😀 right after 😀")], "v2"));
    expect(target.index.resolve(locator)).toMatchObject({ status: "exact", ranges: [target.range("b", 0, 2)] });
    const unresolved = { status: "unresolved" };
    const forged = { ...locator, targets: [{ node: "a", range: { unit: "scalar" as const, start: 5, end: 7 } }] };
    expect(target.index.resolve(forged)).toEqual(unresolved);
    const sameRevision = subject(article([text("a", "xxxx left 😀 right")]));
    expect(sameRevision.index.resolve(locator)).toEqual(unresolved);
    expect(target.index.resolve({ ...locator, quote: { ...locator.quote, prefix: "", suffix: "" } })).toEqual(unresolved);
    const changed = subject(article([text("x", "left  😀 right")], "v2"));
    expect(changed.index.resolve(locator)).toEqual(unresolved);
    const duplicate = subject(article([text("a", "left 😀 right left 😀 right")], "v2"));
    expect(duplicate.index.resolve(locator)).toEqual({ status: "ambiguous" });
    const repeated = subject(article([text("a", "aaaa")], "v2"));
    expect(repeated.index.resolve({ ...locator, quote: { prefix: "a", exact: "a", suffix: "a" } })).toEqual({ status: "ambiguous" });
    const unrelated = subject(article([text("a", "left 😀 right")], "v2"), { kind: "item", itemId: owner.materialId });
    expect(unrelated.index.resolve(locator)).toEqual(unresolved);
  });
});

describe("strict locator persistence", () => {
  it("round-trips v1 only and rejects invalid ranges, broken Unicode and unbounded graphs", () => {
    expect(parseLocator(serializeLocator(old))).toEqual(old);
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    for (const invalid of [
      null, "{", "text-quote:v2:foo", cyclic, { ...old, extra: true }, { ...old, schema: "content.locator.v0" },
      { ...old, quote: { prefix: "", exact: "\uD800", suffix: "" } },
      { ...old, targets: [{ node: "phrase", range: { unit: "utf16", start: 0, end: 1 } }] },
      { ...old, targets: [{ node: "phrase", range: { unit: "scalar", start: 2, end: 2 } }] },
      { ...old, fallback: [{ source: "src", loc: { kind: "bytes", start: 3, end: 2 } }] },
      { ...old, fallback: [{ source: "src", loc: { kind: "pdf", page: 1, rects: [{ x: 1, y: 0, w: 1, h: 1 }] } }] },
    ]) expect(parseLocator(invalid)).toBeUndefined();
    const object: ContentLocator = { ...old, targets: [{ node: "frame" }] };
    expect(parseLocator(object)).toEqual(object); // Object locators are valid but cannot claim a text range.
    expect(subject(contentDocumentSchema.parse(docs.vid)).index.resolve(object)).toEqual({ status: "unresolved" });
  });

  it("applies the native 20,000-scalar limit to the complete encoded object, never truncating it", () => {
    const locator = structuredClone(old);
    const extra = 20_000 - Array.from(serializeLocator(locator)!).length;
    locator.quote!.exact += "😀".repeat(extra);
    const encoded = serializeLocator(locator)!;
    expect(Array.from(encoded)).toHaveLength(20_000);
    expect(parseLocator(encoded)).toEqual(locator);
    expect(parseLocator(encoded + " ")).toBeUndefined();
    locator.quote!.exact += "字";
    expect(serializeLocator(locator)).toBeUndefined();
    const long = subject(article([text("a", "😀".repeat(20_000))]));
    expect(long.index.locate([long.range("a", 0, 40_000)])).toBeUndefined();
    expect(long.index.locate([long.range("a", 39_998, 40_000)])?.quote.prefix).toBe("😀".repeat(32));
  });
});
