import type { Actions, ContentDocument, Relation, Resource } from "../document";
import { walkContent, type ContentNode } from "../semantic";

export interface ReaderOptions {
  policy?: "focus" | "full";
  /** Targets of annotations, a pending jump, or other host-owned references. */
  protectedNodes?: readonly string[];
}

type Timed = Extract<Relation, { kind: "timed" }>;
type Frame = Extract<Relation, { kind: "depictsAt" }>;

function append<T>(map: Map<string, T[]>, id: string, value: T) {
  const list = map.get(id);
  if (list) list.push(value);
  else map.set(id, [value]);
}

/** Index only declared relations. No source bytes, text, locators or extension payloads
 * participate in visibility decisions. In particular a reference can follow its target. */
export class ReaderPolicy {
  readonly mode: "focus" | "full";
  readonly nodes = new Map<string, ContentNode>();
  readonly resources: Map<string, Resource>;
  readonly backlinks = new Map<string, string[]>();
  readonly frames = new Map<string, Frame[]>();
  readonly times = new Map<string, Timed[]>();
  readonly playback = new Map<string, Timed>();
  readonly protected = new Set<string>();
  private readonly verified = new Set<string>();

  constructor(doc: ContentDocument, options: ReaderOptions) {
    this.mode = options.policy ?? "focus";
    this.resources = new Map(doc.resources.map((r) => [r.id, r]));
    const parents = new Map<string, string>();
    const hasMoment = new Set<string>();
    const targets = new Set(options.protectedNodes);
    if (doc.meta.titleNode) targets.add(doc.meta.titleNode);
    for (const { dest } of doc.meta.companions ?? []) {
      if (dest.kind === "node") targets.add(dest.target);
    }
    walkContent(doc.body, (node, parent) => {
      this.nodes.set(node.id, node);
      if (parent) parents.set(node.id, parent);
      if ("dest" in node && node.dest?.kind === "node") {
        targets.add(node.dest.target);
        if (node.func === "ref" && node.kind === "footnote") {
          append(this.backlinks, node.dest.target, node.id);
          targets.add(node.id);
        }
      }
      if ("dest" in node && node.dest?.kind === "moment" && node.dest.media === doc.meta.primaryMedia) {
        let owner = parent;
        while (owner && !hasMoment.has(owner)) {
          hasMoment.add(owner);
          owner = parents.get(owner);
        }
      }
    }, (record, parent) => parents.set(record.id, parent));
    for (const relation of doc.relations) {
      if (relation.kind === "depictsAt") append(this.frames, relation.from, relation);
      if (relation.kind === "timed") {
        append(this.times, relation.from, relation);
        const { from, media, range, startMs } = relation;
        // A primary playback surface may expose one seek command per utterance.
        // Word cues alone and secondary clocks do not create more buttons.
        if (!range && media === doc.meta.primaryMedia && this.nodes.get(from)?.func === "q.utterance" &&
            !hasMoment.has(from) && startMs < (this.playback.get(from)?.startMs ?? Infinity)) {
          this.playback.set(from, relation);
        }
      }
      if ("to" in relation) targets.add(relation.to);
      targets.add(relation.from);
    }

    // A confidence badge alone is insufficient. Its evidence must actually identify
    // the group, and contradictory assessments about it or its links keep it open.
    const evidence = new Map(doc.provenance
      .filter((e) => e.outcome === "mapped" || e.outcome === "merged")
      .map((e) => [e.id, new Set(e.targets)]));
    for (const a of doc.assessments) {
      const aside = this.nodes.get(a.node)?.func === "q.aside";
      if (a.field !== "purpose" && !(aside && a.field === "role")) continue;
      if (a.confidence === "high" && a.evidence.some((id) => evidence.get(id)?.has(a.node))) {
        if (a.field === (aside ? "role" : "purpose")) this.verified.add(a.node);
      } else {
        targets.add(a.node);
      }
    }
    for (const target of targets) {
      let id: string | undefined = target;
      while (id && !this.protected.has(id)) {
        this.protected.add(id);
        id = parents.get(id);
      }
    }
  }

  collapse(group: Actions): boolean {
    return this.mode === "focus" && !this.protected.has(group.id) &&
      this.verified.has(group.id) && group.purpose === "share" &&
      group.items.every((link) => link.purpose === "share" && link.dest.kind !== "unresolved");
  }

  collapseSponsor(id: string): boolean {
    const node = this.nodes.get(id);
    return node?.func === "q.aside" && node.role === "sponsor" && this.mode === "focus" &&
      !this.protected.has(id) && this.verified.has(id);
  }
}
