import { describe, expect, it } from "vitest";
import { compileReaderPlan, type ReaderOptions } from "./compiler";
import { contentDocumentSchema, type ContentDocument } from "./document";
import fixtures from "./fixtures/docs.json";
import type { Op } from "./plan";
import { validateReaderPlan } from "./plan-validation";
import { validateReaderProjection } from "./reader-map";

function subject(key: keyof typeof fixtures, edit?: (doc: ContentDocument) => void, options?: ReaderOptions) {
  const doc = contentDocumentSchema.parse(fixtures[key]);
  edit?.(doc);
  const { plan, projection, bindings } = compileReaderPlan(doc, options);
  const check = (opts = options) => validateReaderProjection(doc, plan, projection, bindings, opts);
  expect(validateReaderPlan(plan)).toEqual([]);
  expect(check()).toEqual([]);
  function op<K extends Op["op"]>(source: string, kind: K) {
    const entries = projection.map.filter((m) => m.inputs[0]?.node === source);
    const target = plan.ops.find((o): o is Extract<Op, { op: K }> =>
      o.op === kind && entries.some((m) => m.output.kind === "node" && m.output.path === o.id));
    if (!target) throw new Error("Missing " + kind + " for " + source);
    return target;
  }
  const action = (id: string) => plan.actions.find((a) => a.id === op(id, "control").action)!.binding;
  function remove(...targets: Op[]) {
    const ids = new Set(targets.map((o) => o.id));
    plan.ops = plan.ops.filter((o) => !ids.has(o.id));
    for (const o of plan.ops) if ("children" in o) o.children = o.children.filter((id) => !ids.has(id));
    projection.map = projection.map.filter((m) => m.output.kind !== "node" || !ids.has(m.output.path));
  }
  return { doc, plan, projection, bindings, check, op, action, remove };
}

describe("reader source coverage", () => {
  it("detects a paragraph removed together with its operations and map", () => {
    const s = subject("mail");
    s.remove(s.op("lead", "box"), s.op("leadt", "text"));
    expect(validateReaderPlan(s.plan)).toEqual([]);
    expect(s.check()).toContain("coverage");
  });

  it("does not mistake an empty parent for its missing explanation or speaker", () => {
    const s = subject("mix");
    s.remove(s.op("live", "text"));
    expect(validateReaderPlan(s.plan)).toEqual([]);
    expect(s.check()).toContain("copy");
    const transcript = subject("vid");
    transcript.op("turn", "text").copy = transcript.op("phrase", "text").copy;
    expect(transcript.check()).toContain("copy");
  });

  it("checks the physical rows even when an entire row has no source cell of its own", () => {
    const s = subject("tab", (doc) => {
      const table = doc.body.find((n) => n.func === "table")!;
      const first = table.cells[0]!;
      table.headRows = 0;
      delete table.rowGroups;
      table.cells = [{ ...first, rowspan: table.rows, colspan: table.columns }];
      doc.provenance = [];
    });
    const row = s.plan.ops.find((o) => o.op === "box" && o.element === "tr" && !o.children.length)!;
    s.remove(row);
    expect(s.check()).toContain("span");
  });

  it("requires exact copy provenance even for otherwise well-formed map records", () => {
    const s = subject("vid");
    const phrase = s.projection.map.find((m) => m.inputs[0]?.node === "phrase")!;
    phrase.mode = "normalize";
    expect(s.check()).toContain("copy");
    phrase.mode = "copy";
    phrase.inputs[0]!.range = { unit: "scalar", start: 0, end: 10 };
    expect(s.check()).toContain("map");
    delete phrase.inputs[0]!.range;
    phrase.inputs.push({ node: "frameCapt" });
    expect(s.check()).toContain("map");
    phrase.inputs.pop();
    if (phrase.output.kind !== "node") throw new Error("Expected an op mapping");
    phrase.output.range = { unit: "utf16", start: 0, end: 2 };
    expect(s.check()).toContain("map");
  });

  it("does not accept reordered actions or an outline entry pointing at the title", () => {
    const mail = subject("mail");
    mail.op("download", "box").children.reverse();
    expect(mail.check()).toContain("order");
    const paper = subject("paper");
    paper.plan.outline[0]!.target = paper.op("title", "box").id;
    expect(paper.check()).toContain("outline");
  });

  it("does not let an external paragraph hide behind a generated row inside a fold", () => {
    const s = subject("mail");
    const share = s.op("share", "fold");
    const lead = s.op("lead", "box");
    const root = s.plan.ops.find((o) => o.id === s.plan.root)!;
    const row = s.plan.ops.find((o) => o.id === share.children[0])!;
    if (root.op !== "box" || row.op !== "box") throw new Error("Missing wrapper");
    root.children = root.children.filter((id) => id !== lead.id);
    row.children.push(lead.id);
    expect(validateReaderPlan(s.plan)).toEqual([]);
    expect(s.check()).toContain("visibility");
  });

  it("distinguishes closed content from a visible summary, including host-protected descendants", () => {
    const s = subject("mix");
    s.projection.decisions.push({ node: "qs", disposition: "shown" });
    expect(s.check()).toEqual([]);
    s.projection.decisions.push({ node: "detpt", disposition: "shown" });
    expect(s.check()).toContain("visibility");
    s.projection.decisions.pop();
    expect(s.check({ protectedNodes: ["detpt"] })).toContain("visibility");
    expect(s.check({ policy: "full" })).toContain("identity");
    const mail = subject("mail");
    expect(mail.check({ protectedNodes: ["im1", "adt"] })).toContain("visibility");
    mail.doc.assessments.find((a) => a.node === "sponsor")!.field = "purpose";
    expect(mail.check()).toContain("visibility");
  });

  it("rejects false suppression, even of an equivalent form that has become protected", () => {
    const s = subject("math", (doc) => {
      const eq = doc.body.find((n) => n.func === "math.equation")!;
      eq.agreement = "equivalent";
    });
    expect(s.check({ protectedNodes: ["tex"] })).toContain("visibility");
    s.projection.decisions.push({ node: "start", disposition: "suppressed", reason: "equivalent-form" });
    expect(s.check()).toContain("visibility");
  });
});

describe("reader capabilities and media", () => {
  it("checks both sides of footnote jumps, including the specific output location", () => {
    const s = subject("mix");
    s.bindings[s.action("fn")] = { type: "jump", target: s.op("fn1", "control").id };
    expect(s.check()).toContain("binding");
    const other = subject("mix");
    other.bindings[other.action("fn1")] = { type: "jump", target: other.op("cite", "control").id };
    expect(other.check()).toContain("binding");
  });

  it("rejects an open binding for an internal destination and a missing frame seek", () => {
    const fig = subject("fig");
    fig.bindings[fig.action("ref7")] = { type: "open", link: "ref7", dest: { kind: "node", target: "result" } };
    expect(fig.check()).toContain("binding");
    const s = subject("vid");
    const command = s.op("frame", "control");
    delete s.bindings[s.action("frame")];
    s.plan.actions = [];
    s.remove(command, ...s.plan.ops.filter((o) => command.children.includes(o.id)));
    expect(validateReaderPlan(s.plan)).toEqual([]);
    expect(s.check()).toContain("binding");
  });

  it("checks media poster and adapter and keeps authored alternatives reachable", () => {
    const s = subject("vid", (doc) => doc.body.push({
      id: "movie", func: "q.media", name: "Demonstration", source: "video", poster: "still",
      fallback: [{ id: "p", func: "par", body: [{ id: "t", func: "text", text: "Transcript" }] }],
    }));
    const movie = s.op("movie", "surface");
    movie.adapter = "audio";
    expect(s.check()).toContain("asset");
    movie.adapter = "video";
    delete movie.poster;
    expect(s.check()).toContain("asset");
    const code = subject("tech");
    code.op("code", "surface").failure = code.op("titlet", "text").copy;
    expect(code.check()).toContain("copy");
  });

  it("does not grant an unrequested capability or mislabel a failed icon", () => {
    const s = subject("mail");
    s.plan.actions.push({ id: "extra", binding: "missing" });
    expect(validateReaderPlan(s.plan)).toContain("action");
    expect(s.check()).toContain("binding");
    s.plan.actions.pop();
    s.op("im0", "image").onError = { kind: "label", copy: s.op("l1", "control").name };
    expect(validateReaderPlan(s.plan)).toContain("loss");
  });

  it("rejects wrong clocks, valid but wrong ranges, misplaced cues and unequal multiplicity", () => {
    const s = subject("vid");
    const [whole, word] = s.plan.cues;
    if (!whole || !word) throw new Error("Missing timed relations");
    const check = (cues: typeof s.plan.cues) => {
      s.plan.cues = cues;
      expect(validateReaderPlan(s.plan)).toEqual([]);
      expect(s.check()).toContain("cue");
    };
    check([whole, { ...word, clock: s.op("frameImg", "image").asset }]);
    check([whole, { ...word, utf16: { start: 1, end: 3 } }]);
    check([whole, { ...word, endMs: word.endMs + 1 }]);
    check([{ ...whole, target: s.op("turn", "text").id }, word]);
    check([whole]);
    check([whole, word, word]);
    s.plan.cues = [word, whole];
    expect(s.check()).toEqual([]);
  });
});
