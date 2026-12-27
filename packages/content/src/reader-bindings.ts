import { formulaChoice } from "./compiler/policy";
import type { ContentDocument, Dest, FormulaForm } from "./document";
import type { ReaderPlan } from "./plan";
import type { ReaderBinding } from "./projection";
import type { ContentNode } from "./semantic";

export interface ReaderIndex {
  nodes: Map<string, ContentNode>;
  parents: Map<string, string | undefined>;
  forms: Map<string, FormulaForm>;
  /** One source can produce multiple ops. Only its primary op is a jump or cue target. */
  primary: Map<string, string>;
  mapped: Map<string, string | undefined>;
  copy: Map<string, string>;
}

function sameDestination(a: Dest, b: Dest) {
  // Dest variants have only primitive fields. Ignore property order after a round trip.
  return !!b && Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([key, value]) => Object.hasOwn(b, key) && Reflect.get(b, key) === value);
}

// Counts preserve repeated source relations. A set would let a duplicate action
// or cue stand in for one that was dropped.
function count(bag: Map<string, number>, delta: 1 | -1, ...parts: unknown[]) {
  const key = JSON.stringify(parts);
  const next = (bag.get(key) ?? 0) + delta;
  if (next) bag.set(key, next);
  else bag.delete(key);
}

function destination(n: ContentNode): Dest | undefined {
  if ("dest" in n) return n.dest;
  if (n.func === "q.bib-entry" && n.url) return { kind: "url", url: n.url };
  return undefined;
}

export function actionable(dest: Dest) {
  return dest.kind !== "unresolved" || !!dest.fallbackUrl;
}

function checkActions(
  doc: ContentDocument, plan: ReaderPlan, index: ReaderIndex,
  actions: Map<string, ReaderBinding | undefined>, errors: Set<string>,
) {
  const { nodes, parents, primary, mapped, copy } = index;
  const pending = new Map<string, number>();
  const authored = new Set<string>();
  for (const n of nodes.values()) {
    const dest = destination(n);
    if (!dest || !actionable(dest)) continue;
    if (dest.kind === "node") {
      count(pending, 1, n.id, "jump", primary.get(dest.target));
      if (n.func === "ref" && n.kind === "footnote") {
        count(pending, 1, dest.target, "jump", primary.get(n.id));
      }
    } else if (dest.kind === "moment") {
      count(pending, 1, n.id, "seek", dest.media, dest.atMs);
      if (dest.media === doc.meta.primaryMedia) {
        let p = parents.get(n.id);
        while (p && !authored.has(p)) {
          authored.add(p);
          p = parents.get(p);
        }
      }
    } else count(pending, 1, n.id, "open");
  }
  if (doc.meta.extent === "abstract") {
    for (const [entry, c] of doc.meta.companions?.entries() ?? []) {
      if ((c.kind === "pdf" || c.kind === "full-text") && actionable(c.dest)) {
        count(pending, 1, doc.meta.id, "companion", entry);
      }
    }
  }
  const playback = new Map<string, number>();
  for (const r of doc.relations) {
    if (r.kind === "depictsAt") count(pending, 1, r.from, "seek", r.media, r.atMs);
    if (r.kind === "timed" && !r.range && r.media === doc.meta.primaryMedia &&
        nodes.get(r.from)?.func === "q.utterance" && !authored.has(r.from)) {
      playback.set(r.from, Math.min(playback.get(r.from) ?? Infinity, r.startMs));
    }
  }
  for (const [id, time] of playback) count(pending, 1, id, "seek", doc.meta.primaryMedia, time);

  for (const op of plan.ops) {
    if (op.op !== "control") continue;
    const source = mapped.get(op.id);
    const n = source ? nodes.get(source) : undefined;
    const b = actions.get(op.action);
    if (n?.func === "link" && copy.get(op.name) !== n.name) errors.add("binding");
    switch (b?.type) {
      case "open": {
        const dest = n && destination(n);
        if (!dest || source !== b.link || !sameDestination(dest, b.dest)) errors.add("binding");
        count(pending, -1, source, "open");
        break;
      }
      case "seek": count(pending, -1, source, "seek", b.media, b.atMs); break;
      case "jump": count(pending, -1, source, "jump", b.target); break;
      case "companion":
        if (copy.get(op.name) !== doc.meta.companions?.[b.entry]?.name) errors.add("binding");
        count(pending, -1, source, "companion", b.entry);
        break;
      default: errors.add("binding");
    }
  }
  if (pending.size) errors.add("binding");
}

function checkCues(
  doc: ContentDocument, plan: ReaderPlan, { nodes, primary }: ReaderIndex,
  assets: Map<string, ReaderBinding | undefined>, errors: Set<string>,
) {
  const pending = new Map<string, number>();
  const offsets = new Map<string, Uint32Array>();
  for (const r of doc.relations) {
    if (r.kind !== "timed") continue;
    let start: number | undefined;
    let end: number | undefined;
    if (r.range) {
      const n = nodes.get(r.from);
      if (n?.func !== "text" && n?.func !== "raw") { errors.add("cue"); continue; }
      let positions = offsets.get(r.from);
      if (!positions) {
        // One scalar-to-UTF-16 pass per timed leaf, independent of the cue count.
        positions = new Uint32Array(n.text.length + 1);
        let scalar = 0;
        for (const ch of n.text) {
          positions[scalar + 1] = positions[scalar]! + ch.length;
          scalar++;
        }
        offsets.set(r.from, positions);
      }
      start = positions[r.range.start];
      end = positions[r.range.end];
      if (start === undefined || end === undefined || start >= end) errors.add("cue");
    }
    count(pending, 1, primary.get(r.from), r.media, r.startMs, r.endMs, start, end);
  }
  for (const cue of plan.cues) {
    const clock = assets.get(cue.clock);
    if (clock?.type !== "resource") { errors.add("cue"); continue; }
    count(pending, -1, cue.target, clock.resource, cue.startMs, cue.endMs, cue.utf16?.start, cue.utf16?.end);
  }
  if (pending.size) errors.add("cue");
}

export function checkReaderBindings(
  doc: ContentDocument, plan: ReaderPlan, index: ReaderIndex,
  bindings: Readonly<Record<string, ReaderBinding>>, errors: Set<string>,
) {
  const resolve = (key: string) => Object.hasOwn(bindings, key) ? bindings[key] : undefined;
  const slots = new Set([...plan.assets, ...plan.actions].map((s) => s.binding));
  if (slots.size !== Object.keys(bindings).length) errors.add("binding");
  for (const key of slots) if (!resolve(key)) errors.add("binding");
  const assets = new Map(plan.assets.map((a) => [a.id, resolve(a.binding)]));
  const actions = new Map(plan.actions.map((a) => [a.id, resolve(a.binding)]));
  checkActions(doc, plan, index, actions, errors);
  checkCues(doc, plan, index, assets, errors);

  const { mapped, nodes, forms, copy } = index;
  const resources = new Map(doc.resources.map((r) => [r.id, r.kind]));
  const resource = (slot: string | undefined) => {
    const b = slot ? assets.get(slot) : undefined;
    return b?.type === "resource" ? b.resource : undefined;
  };
  for (const op of plan.ops) {
    if (op.op !== "image" && op.op !== "surface") continue;
    const source = mapped.get(op.id);
    const n = source ? nodes.get(source) : undefined;
    const form = source ? forms.get(source) : undefined;
    if (op.op === "image") {
      const expected = n?.func === "image" ? n.source : form?.format === "image" ? form.source : undefined;
      if (!expected || resource(op.asset) !== expected) errors.add("asset");
      if (n?.func === "image") {
        if (n.role === "icon" && op.size !== "glyph-s") errors.add("geometry");
        if (n.alt !== undefined && copy.get(op.alt) !== n.alt) errors.add("copy");
      }
    } else if (n?.func === "q.media") {
      if (resource(op.asset) !== n.source || op.adapter !== resources.get(n.source) ||
          !!op.poster !== !!n.poster || resource(op.poster) !== n.poster) errors.add("asset");
      if (copy.get(op.label) !== n.name || copy.get(op.failure) !== n.name) errors.add("copy");
    } else {
      const b = assets.get(op.asset);
      const raw = n?.func === "raw" && n.block;
      const literal = raw ? n.text : form && "value" in form ? form.value : undefined;
      if (literal === undefined || b?.type !== "literal" || b.value !== literal ||
          op.adapter !== (raw ? "code-highlighter" : form?.format) || op.poster) errors.add("asset");
      const parent = source && index.parents.get(source);
      const eq = parent ? nodes.get(parent) : undefined;
      const fallback = form && eq?.func === "math.equation" ? formulaChoice(eq, "reader")?.fallback : undefined;
      if (copy.get(op.failure) !== (fallback ?? literal)) errors.add("copy");
    }
  }
}
