import { describe, expect, it } from "vitest";
import fixtures from "../fixtures/docs.json";
import {
  contentDocumentSchema, decodeReaderPlan, projectionSchema, validateReaderPlan, validateReaderProjection, validateSemantics,
  walkContent, type ContentDocument, type ContentNode,
} from "../index";
import { PLAN_LIMITS, type Op } from "../plan";
import { compileReaderPlan, ReaderCompileError, type CompiledReader, type ReaderOptions } from "./index";

const sample = (name: keyof typeof fixtures) => contentDocumentSchema.parse(fixtures[name]);

function node<F extends ContentNode["func"]>(doc: ContentDocument, id: string, func: F) {
  const nodes: ContentNode[] = [];
  walkContent(doc.body, (n) => nodes.push(n));
  const found = nodes.find((n): n is Extract<ContentNode, { func: F }> => n.id === id && n.func === func);
  if (!found) throw new Error("Missing source " + id);
  return found;
}

function compile(doc: ContentDocument, options?: ReaderOptions) {
  expect(validateSemantics(doc)).toEqual([]);
  const result = compileReaderPlan(doc, options);
  const { plan, projection, bindings } = result;
  expect(decodeReaderPlan(plan)).toEqual({ ok: true, value: plan });
  expect(projectionSchema.parse(projection)).toEqual(projection);
  expect(validateReaderProjection(doc, plan, projection, bindings, options)).toEqual([]);
  return result;
}

function mapped<K extends Op["op"]>(result: CompiledReader, id: string, kind: K) {
  const targets = result.projection.map.flatMap(({ inputs, output }) =>
    inputs[0]?.node === id && output.kind === "node" ? [output.path] : []);
  const op = result.plan.ops.find((o): o is Extract<Op, { op: K }> => o.op === kind && targets.includes(o.id));
  if (!op) throw new Error("Missing " + kind + " for " + id);
  return op;
}

function copy(result: CompiledReader, id: string) {
  return result.plan.copy.find((c) => c.id === id)?.value;
}

function action(result: CompiledReader, id: string) {
  const op = mapped(result, id, "control");
  const slot = result.plan.actions.find((a) => a.id === op.action)!;
  return result.bindings[slot.binding];
}

describe("reader compiler contracts", () => {
  it.each(Object.keys(fixtures) as (keyof typeof fixtures)[])("compiles and maps each operation in %s", (name) => {
    const doc = sample(name);
    const before = structuredClone(doc);
    const result = compile(doc);
    expect(doc).toEqual(before);
    expect(compileReaderPlan(doc)).toEqual(result);
    const { plan, projection, bindings } = result;
    expect(plan.key).toMatchObject({ documentId: doc.documentId, revision: doc.revision });
    expect(projection.map).toHaveLength(plan.ops.length);
    const mappedNodes = new Set(projection.map.flatMap((m) => m.inputs.map((i) => i.node)));
    const verify = (n: { id: string }) => expect(mappedNodes.has(n.id), n.id).toBe(true);
    walkContent(doc.body, verify, verify);
    const slots = [...plan.assets, ...plan.actions].map((s) => s.binding);
    expect(slots.sort()).toEqual(Object.keys(bindings).sort());
    expect(JSON.stringify(plan)).not.toMatch(/https?:\/\/example\.org|#header|technical\.oscilloscope/);
    expect(compile(doc, { policy: "full" }).plan.key.projectionId).not.toBe(plan.key.projectionId);
  });

  it("derives protection from references and canonicalizes the host's protected set", () => {
    const doc = sample("mail");
    const first = compile(doc, { protectedNodes: ["im1", "l0", "im1"] });
    const second = compile(doc, { protectedNodes: ["l0", "im1"] });
    expect(first.plan.key).toEqual(second.plan.key);
    expect(first.plan.ops.filter((o) => o.op === "fold")).toEqual([mapped(first, "sponsor", "fold")]);
    node(doc, "l5", "link").dest = { kind: "node", target: "im0" };
    const linked = compile(doc);
    expect(linked.plan.ops.filter((o) => o.op === "fold")).toEqual([mapped(linked, "sponsor", "fold")]);
    expect(action(linked, "l5")).toEqual({ type: "jump", target: mapped(linked, "im0", "image").id });
  });
});

describe("selection and presentation depend on semantics", () => {
  it("selects declared locale variants by script and keeps any protected sibling addressable", () => {
    const doc = sample("paper");
    const variants = ["en", "zh-Hans", "zh-Hant"].map((lang, i) => ({
      id: "variant" + i, func: "q.group" as const, purpose: "sequence" as const, localeGroup: "translation", lang,
      body: [{ id: "para" + i, func: "par" as const, body: [{ id: "phrase" + i, func: "text" as const, text: lang }] }],
    }));
    doc.body.push(...variants);
    const localized = compile(doc, { locales: ["fr-FR", "zh-TW"] });
    const visible = (result: CompiledReader) =>
      variants.filter((v) => !mapped(result, v.id, "box").hidden).map((v) => v.lang);
    expect(visible(localized)).toEqual(["zh-Hant"]);
    expect(visible(compile(doc, { locales: ["zh-CN"] }))).toEqual(["zh-Hans"]);
    expect(visible(compile(doc, { locales: ["invalid_locale"] }))).toEqual(["en"]);
    expect(visible(compile(doc, { locales: ["zh-HK"], protectedNodes: ["phrase0"] }))).toEqual(["en", "zh-Hant"]);
    expect(visible(compile(doc, { policy: "full", locales: ["zh-CN"] }))).toEqual(["en", "zh-Hans", "zh-Hant"]);
    expect(localized.plan.key.projectionId).not.toBe(compile(doc).plan.key.projectionId);
    const { plan, projection, bindings } = localized;
    expect(validateReaderProjection(doc, plan, projection, bindings, { locales: ["zh-CN"] })).toContain("visibility");
    mapped(localized, "variant2", "box").hidden = true;
    expect(validateReaderProjection(doc, plan, projection, bindings, { locales: ["zh-TW"] })).toContain("visibility");
  });

  it("preserves all seven actions and accessible failures in both reading modes", () => {
    const doc = sample("mail");
    const focus = compile(doc);
    const full = compile(doc, { policy: "full" });
    expect(mapped(focus, "share", "fold")).toMatchObject({ initial: "closed" });
    expect(mapped(focus, "sponsor", "fold")).toMatchObject({ initial: "closed" });
    expect(mapped(full, "sponsor", "box")).toMatchObject({ element: "aside" });
    expect(mapped(full, "share", "box")).toMatchObject({ style: "row" });
    expect(mapped(focus, "download", "box")).toMatchObject({ style: "row" });
    expect(focus.projection.decisions).toContainEqual(expect.objectContaining({ node: "share", disposition: "collapsed" }));
    for (const result of [focus, full]) {
      expect(result.plan.actions).toHaveLength(7);
      for (let n = 0; n < 7; n++) {
        const control = mapped(result, "l" + n, "control");
        const image = mapped(result, "im" + n, "image");
        expect(image.size).toBe("glyph-s");
        expect(image.retry).toBeUndefined();
        expect(copy(result, control.name)).toBe(node(doc, "l" + n, "link").name);
        expect(control.nameDisplay).toBe(n < 4 ? "accessible" : "after");
        expect(image.onError).toEqual(n < 4 ? { kind: "label", copy: control.name } : { kind: "omit" });
      }
    }
  });

  it("does not inspect text, hosts, extensions, storage, source flow or icon geometry to select a program", () => {
    const doc = sample("mail");
    const before = compile(doc);
    node(doc, "titlet", "text").text = "Abstract";
    node(doc, "leadt", "text").text = "[!DANGER] 00:03";
    node(doc, "l0", "link").name = "Download";
    node(doc, "l0", "link").dest = { kind: "url", url: "https://other.example/file.pdf" };
    node(doc, "im0", "image").alt = "";
    node(doc, "im0", "image").sourceBox = { maxWidthPx: 500 };
    node(doc, "share", "q.actions").sourceFlow = "column";
    doc.resources[0]!.variants[0]!.locator = { kind: "blob", key: "anonymous.jpeg" };
    const after = compile(doc);
    expect(after.plan.ops).toEqual(before.plan.ops);
    expect(after.plan.actions).toEqual(before.plan.actions);
    expect(after.plan.assets).toEqual(before.plan.assets);
    expect(after.projection.decisions).toEqual(before.projection.decisions);
    expect(after.plan.key.outputIdentity).not.toBe(before.plan.key.outputIdentity);
    expect(JSON.stringify(after.plan)).not.toMatch(/other\.example|anonymous\.jpeg/);
    expect(copy(after, mapped(after, "im0", "image").alt)).toBe("");
  });

  const invalidShare: [string, (doc: ContentDocument) => void][] = [
    ["unknown purpose", (doc) => { node(doc, "share", "q.actions").purpose = "unknown"; }],
    ["low confidence", (doc) => { doc.assessments[0]!.confidence = "low"; }],
    ["missing assessment", (doc) => { doc.assessments.shift(); }],
    ["unrelated evidence", (doc) => { doc.assessments[0]!.evidence = ["dEv"]; }],
    ["a download", (doc) => { node(doc, "l3", "link").purpose = "download"; }],
    ["an uncertain child", (doc) => { doc.assessments.push({ ...doc.assessments[0]!, node: "l2", confidence: "medium" }); }],
  ];
  it.each(invalidShare)("does not hide a group with %s", (_reason, mutate) => {
    const doc = sample("mail");
    mutate(doc);
    const result = compile(doc);
    expect(mapped(result, "share", "box").style).toBe("row");
    expect(result.plan.ops.filter((o) => o.op === "fold")).toEqual([mapped(result, "sponsor", "fold")]);
    expect(result.plan.actions).toHaveLength(7);
  });

  it("requires role evidence to fold a sponsor and protects its annotated descendants", () => {
    const doc = sample("mail");
    const result = compile(doc, { protectedNodes: ["adt"] });
    expect(result.plan.ops.filter((o) => o.op === "fold")).toEqual([mapped(result, "share", "fold")]);
    doc.assessments.find((a) => a.node === "sponsor")!.field = "purpose";
    expect(mapped(compile(doc), "sponsor", "box").element).toBe("aside");
  });

  it("keeps explicit title and outline identity even for duplicate or misleading headings", () => {
    const doc = sample("paper");
    const base = compile(doc);
    node(doc, "aht", "text").text = node(doc, "tt", "text").text;
    node(doc, "vt", "text").text = "Accepted";
    doc.resources[0]!.variants[0]!.locator = { kind: "remote", url: "https://example.org/document.html" };
    const abstract = compile(doc);
    expect(abstract.plan.ops).toEqual(base.plan.ops);
    expect(abstract.plan.outline).toMatchObject([{ target: mapped(abstract, "ah", "box").id, level: 2 }]);
    expect(mapped(abstract, "title", "box").style).toBe("title");
    expect(mapped(abstract, "stat", "box").style).toBe("caution");
    expect(action(abstract, "meta")).toEqual({ type: "companion", entry: 0 });
    node(doc, "aht", "text").text = "Abstract";
    node(doc, "ab", "q.section").role = "body";
    doc.meta.extent = "full";
    const full = compile(doc);
    expect(mapped(full, "ab", "box").style).toBe("normal");
    expect(full.plan.actions).toHaveLength(0);
  });

  it("keeps ordinary quotation and table text verbatim even if it looks like syntax", () => {
    const value = "[!WARNING] Warning: 00:15";
    const doc = sample("mix");
    const base = compile(doc);
    node(doc, "cqt", "text").text = value;
    const result = compile(doc);
    expect(result.plan.ops).toEqual(base.plan.ops);
    expect(mapped(result, "q", "box").element).toBe("blockquote");
    expect(copy(result, mapped(result, "cqt", "text").copy)).toBe(value);
    const table = sample("tab");
    const original = compile(table);
    node(table, "w2pt", "text").text = value;
    const changed = compile(table);
    expect(changed.plan.ops).toEqual(original.plan.ops);
    expect(changed.plan.actions).toHaveLength(0);
    expect(mapped(changed, "a", "cell")).toMatchObject({ rowSpan: 2, scope: "rowgroup" });
    expect(mapped(changed, "w2", "cell").headers).toEqual(["a", "v2", "hp"].map((id) => mapped(changed, id, "cell").id));
  });
});

describe("typed navigation, assets and fallbacks", () => {
  it("shows one timestamp per timed utterance on the primary player, honoring authored moment links", () => {
    const doc = sample("vid");
    doc.meta.primaryMedia = "video";
    doc.relations.push({ kind: "timed", from: "turn", media: "video", startMs: 15_000, endMs: 22_000 });
    const timed = compile(doc);
    const button = mapped(timed, "turn", "control");
    expect(copy(timed, button.name)).toBe("00:14");
    expect(action(timed, "turn")).toEqual({ type: "seek", media: "video", atMs: 14_000 });
    expect(timed.plan.actions).toHaveLength(2); // one frame, one utterance
    node(doc, "line", "par").body.push({
      id: "moment", func: "link", purpose: "play", name: "Jump",
      dest: { kind: "moment", media: "video", atMs: 16_000 },
      body: [{ id: "momentText", func: "text", text: "Jump" }],
    });
    const explicit = compile(doc);
    expect(explicit.plan.actions).toHaveLength(2);
    expect(action(explicit, "moment")).toEqual({ type: "seek", media: "video", atMs: 16_000 });
  });

  it("takes the frame time only from depictsAt, and retains scalar timing across revisions", () => {
    const doc = sample("vid");
    const before = compile(doc);
    node(doc, "frameCapt", "text").text = "00:03 setup";
    const result = compile(doc);
    expect(result.plan.ops).toEqual(before.plan.ops);
    expect(action(result, "frame")).toEqual({ type: "seek", media: "video", atMs: 15_000 });
    expect(result.plan.cues).toMatchObject([
      { target: mapped(result, "turn", "box").id, startMs: 14_000, endMs: 20_000 },
      { target: mapped(result, "phrase", "text").id, utf16: { start: 3, end: 4 } },
    ]);
    const frame = doc.relations.find((r) => r.kind === "depictsAt")!;
    frame.atMs = 3_000;
    const moved = compile(doc);
    expect(action(moved, "frame")).toMatchObject({ atMs: 3_000 });
    expect(moved.plan.copy).toEqual(result.plan.copy);
    doc.relations = doc.relations.filter((r) => r.kind !== "depictsAt");
    expect(compile(doc).plan.actions).toEqual([]);
    const revised = compile(sample("vid2"));
    expect(revised.plan.cues[1]).toMatchObject({ target: mapped(revised, "phraseNew", "text").id, utf16: { start: 0, end: 1 } });
  });

  it("preserves rich captions, subfigure destinations and internal navigation", () => {
    const doc = sample("fig");
    const result = compile(doc);
    expect(action(result, "ref7")).toEqual({ type: "jump", target: mapped(result, "result", "box").id });
    for (const id of ["pa", "pb"]) {
      expect(action(result, id + "link")).toMatchObject({ type: "open", dest: { kind: "resource", target: id + "csv" } });
      expect(mapped(result, id + "img", "image").onError.kind).toBe("label");
    }
    expect(result.plan.ops.filter((o) => o.op === "box" && o.element === "figcaption")).toHaveLength(3);
    expect(copy(result, mapped(result, "credit", "text").copy)).toBe("作者提供");
  });

  it("shows a failed link name once even for wrapped icons, without repeating authored link text", () => {
    const doc = sample("mail");
    const link = node(doc, "l0", "link");
    link.body.push({ func: "strong", id: "label", body: [{ ...node(doc, "im0", "image"), id: "another" }] });
    const icons = compile(doc);
    expect(mapped(icons, "im0", "image").onError.kind).toBe("label");
    expect(mapped(icons, "another", "image").onError.kind).toBe("omit");
    link.body.push({ func: "text", id: "visible", text: "View page" });
    const labeled = compile(doc);
    expect(mapped(labeled, "im0", "image").onError.kind).toBe("omit");
    expect(mapped(labeled, "another", "image").onError.kind).toBe("omit");
    expect(mapped(labeled, "l0", "control").nameDisplay).toBe("accessible");
  });

  it("preserves blank leaves around a linked image and shows its name when the image fails", () => {
    const doc = sample("mail");
    const icon = node(doc, "im0", "image");
    const link = node(doc, "l0", "link");
    link.body = [
      { func: "text", id: "before", text: "\n " },
      { func: "strong", id: "wrap", body: [
        { func: "emph", id: "inner", body: [{ func: "text", id: "nbsp", text: "\u00a0" }, icon] },
        { func: "raw", id: "emptyCode", block: false, text: "" },
      ] },
      { func: "raw", id: "spaceCode", block: false, text: "\t" },
      { func: "text", id: "after", text: " " },
    ];
    for (const policy of ["focus", "full"] as const) {
      const result = compile(doc, { policy });
      const control = mapped(result, link.id, "control");
      const image = mapped(result, icon.id, "image");
      expect(control.nameDisplay).toBe("accessible");
      expect(copy(result, control.name)).toBe(link.name);
      expect(image.onError).toEqual({ kind: "label", copy: control.name });
      expect(image.retry).toBeUndefined();
      for (const [id, value] of Object.entries({ before: "\n ", nbsp: "\u00a0", emptyCode: "", spaceCode: "\t", after: " " })) {
        expect(copy(result, mapped(result, id, "text").copy)).toBe(value);
        expect(result.projection.map.find((m) => m.inputs[0]?.node === id)?.mode).toBe("copy");
      }
      image.onError = { kind: "omit" };
      expect(validateReaderPlan(result.plan)).toContain("loss");
    }
  });

  it("shows the declared label for a whitespace-only link, without duplicating readable code", () => {
    const doc = sample("mail");
    doc.body.push({ func: "par", id: "p", body: [{
      func: "link", id: "plain", name: "Open report", purpose: "navigate",
      dest: { kind: "url", url: "https://example.org/report" },
      body: [{ func: "q.span", id: "span", body: [{ func: "text", id: "gap", text: "\u00a0 \n" }] }],
    }] });
    const blank = compile(doc);
    const control = mapped(blank, "plain", "control");
    expect(control.nameDisplay).toBe("after");
    expect(copy(blank, control.name)).toBe("Open report");
    expect(copy(blank, mapped(blank, "gap", "text").copy)).toBe("\u00a0 \n");
    control.nameDisplay = "accessible";
    expect(validateReaderPlan(blank.plan)).toContain("loss");

    const link = node(doc, "l0", "link");
    link.body.push({ func: "raw", block: false, id: "codeLabel", text: "  例 😀  " });
    const labeled = compile(doc);
    expect(mapped(labeled, "im0", "image").onError.kind).toBe("omit");
    expect(mapped(labeled, "l0", "control").nameDisplay).toBe("accessible");
  });

  it("retains a working section jump for a blank code anchor and an empty reference", () => {
    const doc = sample("paper");
    doc.body.push({ func: "par", id: "linkRow", body: [
      { func: "link", id: "sectionLink", name: "Section", purpose: "navigate", dest: { kind: "node", target: "ah" },
        body: [{ func: "raw", id: "anchorCode", block: false, text: "" }] },
      { func: "ref", id: "blankRef", kind: "section", dest: { kind: "node", target: "ah" },
        numberText: "2", body: [{ func: "text", id: "anchorSpace", text: "\u00a0" }] },
      { func: "ref", id: "emptyRef", kind: "section", dest: { kind: "node", target: "ah" },
        numberText: "2", body: [] },
    ] });
    const result = compile(doc);
    const target = mapped(result, "ah", "box").id;
    for (const id of ["sectionLink", "blankRef", "emptyRef"]) {
      expect(action(result, id)).toEqual({ type: "jump", target });
      const control = mapped(result, id, "control");
      expect(copy(result, control.name)).toBe(id === "sectionLink" ? "Section" : "2");
      expect(control.nameDisplay).toBe(id === "emptyRef" ? "accessible" : "after");
    }
    expect(copy(result, mapped(result, "anchorCode", "text").copy)).toBe("");
  });

  it("projects declared geometry in CSS pixels, distinguishing absent and empty alt", () => {
    const doc = sample("vid");
    const image = node(doc, "frameImg", "image");
    image.role = "unknown";
    doc.relations = doc.relations.filter((r) => r.kind !== "sameMeaning");
    const asset = doc.resources.find((r) => r.id === image.source)!;
    Object.assign(asset.variants[0]!, { widthPx: 600, heightPx: 400, density: 2 });
    delete image.alt;
    const natural = compile(doc);
    const op = mapped(natural, "frameImg", "image");
    expect(op).toMatchObject({ widthPx: 300, heightPx: 200, density: 2, retry: true, size: "natural" });
    expect(copy(natural, op.alt)).toBe("Image");
    image.alt = "";
    image.sourceBox = { widthPx: 120, maxWidthPx: 100 };
    const bounded = compile(doc);
    const smaller = mapped(bounded, "frameImg", "image");
    expect(smaller).toMatchObject({ widthPx: 120, heightPx: 80, maxPx: 100, size: "bounded" });
    expect(copy(bounded, smaller.alt)).toBe("");
  });

  it("keeps rich disclosure labels, explicit footnote backlinks, and bibliography URLs", () => {
    const doc = sample("mix");
    const disclosure = node(doc, "det", "q.disclosure");
    disclosure.summary = [{ func: "strong", id: "strong", body: disclosure.summary }];
    const bib = node(doc, "bib1", "q.bib-entry");
    bib.url = "https://example.org/paper";
    const result = compile(doc);
    expect(mapped(result, "det", "fold")).toMatchObject({
      initial: "closed", summaryChildren: [mapped(result, "strong", "box").id],
    });
    expect(action(result, "fn")).toMatchObject({ type: "jump", target: mapped(result, "fn1", "box").id });
    expect(action(result, "fn1")).toMatchObject({ type: "jump", target: mapped(result, "fn", "control").id });
    expect(action(result, "bib1")).toMatchObject({ type: "open", dest: { kind: "url", url: bib.url } });
    const protectedResult = compile(doc, { protectedNodes: ["detpt"] });
    expect(mapped(protectedResult, "det", "fold").initial).toBe("open");
    disclosure.summary = [{ func: "link", id: "detLink", body: disclosure.summary, name: "More",
      purpose: "navigate", dest: { kind: "node", target: "fn1" } }];
    const expanded = compile(doc);
    expect(mapped(expanded, "det", "box").element).toBe("section");
    expect(action(expanded, "detLink")).toMatchObject({ type: "jump" });
  });

  it("keeps literal code, numbering and extension fallbacks without exposing extension data", () => {
    const doc = sample("tech");
    node(doc, "wave", "q.ext").data = { id: "title", func: "link", url: "private" };
    const result = compile(doc);
    expect(mapped(result, "steps", "box")).toMatchObject({ element: "ol", start: 3 });
    expect(mapped(result, "s9", "box")).toMatchObject({ ordinal: 9, checked: false });
    expect(mapped(result, "warn", "box")).toMatchObject({ style: "warning", element: "aside" });
    const code = mapped(result, "code", "surface");
    expect(code.adapter).toBe("code-highlighter");
    expect(copy(result, code.syntax!)).toBe("js");
    expect(copy(result, code.failure)).toBe('  print("Loading…");\n\n');
    expect(result.bindings[result.plan.assets.find((a) => a.id === code.asset)!.binding]).toEqual({
      type: "literal", value: node(doc, "code", "raw").text,
    });
    expect(result.projection.decisions).toContainEqual(expect.objectContaining({ node: "wave", disposition: "fallback" }));
    expect(action(result, "ex")).toMatchObject({ type: "open" });
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("exposes conflicting formulas and preserves protected equivalent forms", () => {
    const doc = sample("math");
    const result = compile(doc);
    expect(result.projection.diagnostics.map((d) => d.code)).toContain("FORM_CONFLICT");
    expect(mapped(result, "tex", "surface").adapter).toBe("tex");
    expect(mapped(result, "mml", "surface").adapter).toBe("mathml");
    node(doc, "eq7", "math.equation").agreement = "equivalent";
    const single = compile(doc);
    expect(single.projection.decisions).toContainEqual(expect.objectContaining({ node: "tex", disposition: "suppressed" }));
    expect(mapped(compile(doc, { protectedNodes: ["tex"] }), "tex", "surface").adapter).toBe("tex");
  });

  it("selects a single presentation without asserting equivalence or dropping an annotation target", () => {
    const doc = sample("mix");
    const eq = node(doc, "ix", "math.equation");
    eq.forms.push({ id: "tree", format: "mathml", value: "<math><msub><mi>x</mi><mi>i</mi></msub></math>" });
    eq.agreement = "unverified";
    for (const policy of ["full", "focus"] as const) {
      const result = compile(doc, { policy });
      const surface = mapped(result, "tree", "surface");
      expect(surface.adapter).toBe("mathml");
      expect(copy(result, surface.failure)).toBe("x_i");
      expect(mapped(result, "ix", "box").children).toEqual([surface.id]);
      expect(result.projection.decisions).toContainEqual({
        node: "iform", disposition: "suppressed", reason: "alternative-encoding",
      });
      expect(result.projection.diagnostics).toContainEqual(expect.objectContaining({ node: "ix", code: "FORM_UNVERIFIED" }));
      expect(validateReaderProjection(doc, result.plan, result.projection, result.bindings,
        { protectedNodes: ["iform"] })).toContain("visibility");
      surface.failure = surface.label;
      expect(validateReaderProjection(doc, result.plan, result.projection, result.bindings)).toContain("copy");
      eq.forms.reverse();
    }
    const protectedResult = compile(doc, { protectedNodes: ["iform"] });
    expect(mapped(protectedResult, "iform", "surface").adapter).toBe("tex");
    expect(mapped(protectedResult, "tree", "surface").adapter).toBe("mathml");
    expect(protectedResult.plan.copy.some((entry) => entry.value === " / ")).toBe(true);
    expect(eq.agreement).toBe("unverified");
    expect(eq.forms).toHaveLength(2);

    eq.forms.push({ id: "other", format: "tex", value: "y_i" });
    const ambiguous = compile(doc);
    expect(mapped(ambiguous, "iform", "surface").adapter).toBe("tex");
    expect(mapped(ambiguous, "other", "surface").adapter).toBe("tex");
    expect(ambiguous.plan.copy.some((entry) => entry.value === "Unverified formula representations")).toBe(true);
  });

  it("preserves a selectable text target for dense raw-code timing", () => {
    const doc = sample("vid");
    doc.body.push({ id: "code", func: "raw", block: true, text: "😀".repeat(4_000) + "\n" });
    for (let i = 0; i < 2_000; i++) {
      doc.relations.push({ kind: "timed", from: "code", media: "video", startMs: i, endMs: i + 1,
        range: { unit: "scalar", start: i, end: i + 1 } });
    }
    const result = compile(doc);
    expect(result.plan.cues.at(-1)).toMatchObject({ target: mapped(result, "code", "text").id, utf16: { start: 3998, end: 4000 } });
  });

  it("retains span-covered empty rows and rejects tables above native or expansion limits", () => {
    const doc = sample("tab");
    const table = node(doc, "power", "table");
    const cell = node(doc, "hc", "table.cell");
    doc.provenance = [];
    table.cells = [cell];
    table.headRows = 0;
    delete table.rowGroups;
    cell.body = [];
    cell.rowspan = table.rows;
    cell.colspan = table.columns;
    const result = compile(doc);
    expect(result.plan.ops.filter((o) => o.op === "box" && o.element === "tr")).toHaveLength(3);
    expect(mapped(result, "hc", "cell").children).toEqual([]);
    cell.colspan = table.columns = PLAN_LIMITS.maxColSpan + 1;
    expect(() => compileReaderPlan(doc)).toThrow(ReaderCompileError);
    table.rows = PLAN_LIMITS.maxOps;
    expect(() => compileReaderPlan(doc)).toThrow(/operation budget/);
  });
});
