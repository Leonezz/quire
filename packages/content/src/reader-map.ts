import type { ContentDocument, Dest, FormulaForm, MetadataField } from "./document";
import type { ReaderPlan } from "./plan";
import type { ContentProjection, ReaderBinding } from "./projection";
import { walkContent, type ContentNode } from "./semantic";

function sameDestination(a: Dest, b: Dest) {
  // Dest variants have only primitive fields. Ignore property order after a round trip.
  return Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([key, value]) => Object.hasOwn(b, key) && Reflect.get(b, key) === value);
}

/**
 * Check the join between an immutable document and one reader output. Runs in the host,
 * never inside the component that paints an op. Both inputs have already been decoded.
 */
export function validateReaderProjection(
  doc: ContentDocument, plan: ReaderPlan, projection: ContentProjection,
  bindings: Readonly<Record<string, ReaderBinding>>,
): string[] {
  const errors = new Set<string>();
  if (doc.documentId !== plan.key.documentId || doc.revision !== plan.key.revision ||
      projection.documentId !== doc.documentId || projection.revision !== doc.revision ||
      projection.projectionId !== plan.key.projectionId || projection.outputIdentity !== plan.key.outputIdentity ||
      projection.target !== "reader") errors.add("identity");

  const nodes = new Map<string, ContentNode>();
  const fields = new Map<string, MetadataField>();
  const forms = new Map<string, FormulaForm>();
  const known = new Set([doc.meta.id]);
  walkContent(doc.body, (n) => {
    nodes.set(n.id, n);
    known.add(n.id);
    if (n.func === "q.metadata") for (const field of n.fields) fields.set(field.id, field);
    if (n.func === "math.equation") for (const form of n.forms) forms.set(form.id, form);
  }, (r) => known.add(r.id));
  const ops = new Map(plan.ops.map((o) => [o.id, o]));
  const copy = new Map(plan.copy.map((c) => [c.id, c.value]));
  const resolve = (key: string) => Object.hasOwn(bindings, key) ? bindings[key] : undefined;
  const assets = new Map(plan.assets.map((a) => [a.id, resolve(a.binding)]));
  const actions = new Map(plan.actions.map((a) => [a.id, resolve(a.binding)]));
  const mapped = new Map<string, string | undefined>();
  const decisions = new Map(projection.decisions.map((d) => [d.node, d.disposition]));
  if (decisions.size !== projection.decisions.length || doc.body.some((n) => !decisions.has(n.id)) ||
      projection.decisions.some((d) => !known.has(d.node))) errors.add("decision");
  for (const { inputs, output, mode } of projection.map) {
    if (output.kind !== "node" || !ops.has(output.path) || inputs.some((t) => !known.has(t.node))) {
      errors.add("map");
      continue;
    }
    if (mapped.has(output.path)) errors.add("map");
    const source = inputs[0]?.node;
    mapped.set(output.path, source);
    if (mode === "copy") {
      const n = source && nodes.get(source);
      const op = ops.get(output.path);
      if (!n || (n.func !== "text" && n.func !== "raw") || op?.op !== "text" || copy.get(op.copy) !== n.text) errors.add("copy");
    }
  }
  if (mapped.size !== ops.size) errors.add("map");

  const seeks = new Set<string>();
  const seekKey = (node: string, media: string, atMs: number) => JSON.stringify([node, media, atMs]);
  for (const r of doc.relations) {
    if (r.kind === "depictsAt") seeks.add(seekKey(r.from, r.media, r.atMs));
    if (r.kind === "timed") seeks.add(seekKey(r.from, r.media, r.startMs));
  }
  const evidence = new Map(doc.provenance.map((e) => [e.id, new Set(e.targets)]));
  const verified = new Set(doc.assessments.filter((a) => a.field === "purpose" && a.confidence === "high" &&
    a.evidence.some((key) => evidence.get(key)?.has(a.node))).map((a) => a.node));

  for (const op of plan.ops) {
    const source = mapped.get(op.id);
    const n = source ? nodes.get(source) : undefined;
    if (op.op === "control") {
      const b = actions.get(op.action);
      const dest: Dest | undefined = n && "dest" in n ? n.dest
        : n?.func === "q.bib-entry" && n.url ? { kind: "url", url: n.url } : undefined;
      switch (b?.type) {
        case "open":
          if (!dest || source !== b.link || !sameDestination(dest, b.dest)) errors.add("binding");
          break;
        case "seek":
          if (!(dest?.kind === "moment" && dest.atMs === b.atMs && dest.media === b.media) &&
              !(source && seeks.has(seekKey(source, b.media, b.atMs)))) errors.add("binding");
          break;
        case "jump": {
          const target = mapped.get(b.target);
          const ref = target ? nodes.get(target) : undefined;
          const back = ref?.func === "ref" && ref.dest.kind === "node" && ref.dest.target === source;
          if (!target || (!back && !(dest?.kind === "node" && dest.target === target))) errors.add("binding");
          break;
        }
        case "companion":
          if (source !== doc.meta.id || !doc.meta.companions?.[b.entry]) errors.add("binding");
          break;
        default: errors.add("binding");
      }
    } else if (op.op === "image") {
      const b = assets.get(op.asset);
      const form = source ? forms.get(source) : undefined;
      const expected = n?.func === "image" ? n.source : form?.format === "image" ? form.source : undefined;
      if (!expected || b?.type !== "resource" || b.resource !== expected) errors.add("asset");
      if (n?.func === "image" && n.role === "icon" && op.size !== "glyph-s") errors.add("geometry");
    } else if (op.op === "surface") {
      const b = assets.get(op.asset);
      const form = source ? forms.get(source) : undefined;
      if (n?.func === "q.media") {
        if (b?.type !== "resource" || b.resource !== n.source) errors.add("asset");
      } else {
        const literal = n?.func === "raw" ? n.text : form && "value" in form ? form.value : undefined;
        if (b?.type !== "literal" || b.value !== literal) errors.add("asset");
      }
    } else if (op.op === "cell") {
      if (n?.func !== "table.cell" || n.rowspan !== op.rowSpan || n.colspan !== op.colSpan ||
          n.header !== (op.as === "th")) errors.add("span");
      if (n?.func !== "table.cell" || (n.headers?.length ?? 0) !== op.headers.length ||
          op.headers.some((key, i) => mapped.get(key) !== n.headers?.[i])) errors.add("header-map");
    } else if (op.op === "box" && op.element === "dd" && source) {
      const field = fields.get(source);
      if (field?.state === "pending" && op.style === "positive") errors.add("tone");
    } else if (op.op === "fold" && op.initial === "closed" && n?.func !== "q.disclosure") {
      if (n?.func !== "q.actions" || n.purpose !== "share" || !verified.has(n.id) ||
          n.items.some((item) => item.purpose !== "share") || projection.policy !== "focus" ||
          decisions.get(n.id) !== "collapsed") errors.add("visibility");
      // An unrelated group cannot be placed under the collapsed heading.
      for (const id of op.children) {
        const child = mapped.get(id);
        if (child && child !== source && nodes.get(child)?.func === "q.actions") errors.add("visibility");
      }
    }
  }
  return [...errors];
}
