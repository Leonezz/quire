import { describe, expect, it } from "vitest";
import documents from "./fixtures/docs.json";
import cases from "./fixtures/content-cases.json";
import examples from "./fixtures/reader.json";
import planCases from "./fixtures/plan-cases.json";
import protocols from "./fixtures/protocols.json";
import {
  alignmentSchema, contentDocumentSchema, decodeDocument, decodeReaderPlan, locatorSchema,
  projectionSchema, readerPlanSchema, validateReaderPlan, validateReaderProjection, type ReaderBinding,
} from "./index";

function mutate(input: unknown, change: { node: string; field: string; set: unknown }): unknown {
  const root = structuredClone(input);
  const pending = [root];
  while (pending.length) {
    const entry = pending.pop();
    if (!entry || typeof entry !== "object") continue;
    if (change.node === "$" || ("id" in entry && entry.id === change.node)) {
      Object.assign(entry, { [change.field]: change.set });
      return root;
    }
    pending.push(...Object.values(entry));
  }
  throw new Error("Missing mutation target " + change.node);
}

const docs: Record<string, unknown> = documents;
const sample = (name: string) => examples[name as keyof typeof examples];
function checkMapping(name: string, plan: unknown) {
  const { sample: doc, projection, bindings } = sample(name);
  const value = readerPlanSchema.parse(plan);
  return [
    ...validateReaderPlan(value),
    ...validateReaderProjection(contentDocumentSchema.parse(docs[doc]), value, projectionSchema.parse(projection),
      bindings as Record<string, ReaderBinding>),
  ];
}

describe("static content and projection contracts", () => {
  it.each(Object.keys(docs))("preserves %s without repair or coercion", (name) => {
    expect(decodeDocument(JSON.stringify(docs[name]))).toEqual({ ok: true, value: docs[name] });
  });
  it.each(cases)("rejects document change $id at $node.$field", (change) => {
    const result = decodeDocument(mutate(docs[change.sample], change));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe(change.expect);
      expect(result.errors).toContain(change.reason);
    }
  });
  it.each(Object.keys(examples))("validates the %s reader plan against its source revision", (name) => {
    const { plan } = sample(name);
    expect(decodeReaderPlan(plan)).toEqual({ ok: true, value: plan });
    expect(checkMapping(name, plan)).toEqual([]);
  });
  it.each(planCases)("rejects plan change $id at $node.$field", (change) => {
    const plan = mutate(sample(change.sample).plan, change);
    if (change.expect === "structure") expect(decodeReaderPlan(plan)).toMatchObject({ ok: false, stage: "structure" });
    else expect(checkMapping(change.sample, plan)).toContain(change.reason);
  });

  it("rejects unknown envelopes, invalid JSON, non-finite numbers, deep, cyclic and oversized inputs", () => {
    expect(decodeDocument({ schema: "another.format", body: [] })).toMatchObject({ ok: false, stage: "structure" });
    expect(decodeDocument("{")).toMatchObject({ ok: false, stage: "json" });
    const circular: unknown[] = [];
    circular.push(circular);
    for (const input of [circular, "[".repeat(150) + "]".repeat(150), [Infinity], JSON.stringify("字".repeat(1_100_000))]) {
      expect(decodeDocument(input)).toMatchObject({ ok: false, stage: "budget" });
    }
  });

  it("does not accept execution hooks or nested controls in an otherwise valid plan", () => {
    const base = readerPlanSchema.parse(examples.mail.plan);
    const control = base.ops.find((o) => o.op === "control")!;
    const image = base.ops.find((o) => o.op === "image")!;
    image.retry = true;
    expect(validateReaderPlan(base)).toContain("nested");
    delete image.retry;
    const second = base.ops.find((o) => o.op === "control" && o !== control)!;
    control.children = [second.id];
    expect(validateReaderPlan(base)).toContain("nested");
    expect(decodeReaderPlan({ ...base, renderText: "override" })).toMatchObject({ ok: false, stage: "structure" });
  });

  it("preserves selector units and refuses inverted, ambiguous or unsupported wire shapes", () => {
    expect(locatorSchema.parse(protocols.locator)).toEqual(protocols.locator);
    expect(alignmentSchema.parse(protocols.alignment)).toEqual(protocols.alignment);
    expect(projectionSchema.parse(protocols.projection)).toEqual(protocols.projection);
    const invalid = structuredClone(protocols.locator);
    invalid.targets[0]!.range.start = 3;
    expect(locatorSchema.safeParse(invalid).success).toBe(false);
    const wrong = structuredClone(protocols.alignment);
    wrong.links[0]!.targets = [];
    expect(alignmentSchema.safeParse(wrong).success).toBe(false);
    expect(locatorSchema.safeParse({ ...invalid, legacy: "v0" }).success).toBe(false);
  });
});
