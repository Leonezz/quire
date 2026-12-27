import type { ContentDocument, Dir, Range } from "../document";
import { OUTPUT_LIMITS } from "../decode";
import { sha256Hex, utf8ByteCount } from "../identity";
import { PLAN_LIMITS, PLAN_SCHEMA, type Box, type Op, type ReaderPlan, type Style } from "../plan";
import type { ContentProjection, ReaderBinding } from "../projection";
import { ReaderPolicy, type ReaderOptions } from "./policy";

export interface CompiledReader {
  plan: ReaderPlan;
  projection: ContentProjection;
  /** Private to the host. Pass only the plan and scoped capability callbacks to the renderer. */
  bindings: Record<string, ReaderBinding>;
}

export class ReaderCompileError extends Error {
  constructor(readonly code: "PLAN_LIMIT" | "INVALID_REFERENCE", detail: string) {
    super(detail);
    this.name = "ReaderCompileError";
  }
}

type WithoutId<T> = T extends Op ? Omit<T, "id"> : never;
type Operation = WithoutId<Op>;
type BoxProps = Omit<Box, "id" | "op" | "element" | "style" | "children">;
type MapMode = ContentProjection["map"][number]["mode"];
type Decision = ContentProjection["decisions"][number];

// Each leaf may have thousands of time ranges. Build its offset table once and
// discard it after emitting the cues. The input contract uses Unicode scalars.
function scalarOffsets(text: string) {
  const offsets = new Uint32Array(text.length + 1);
  let i = 0;
  let position = 0;
  for (const scalar of text) {
    position += scalar.length;
    offsets[++i] = position;
  }
  return (range: Range) => {
    if (range.end > i || range.start >= range.end) {
      throw new ReaderCompileError("INVALID_REFERENCE", "Time range outside its source text");
    }
    return { start: offsets[range.start]!, end: offsets[range.end]! };
  };
}

export function language(node: { lang?: string | undefined; dir?: Dir | undefined }) {
  return { ...(node.lang ? { lang: node.lang } : {}), ...(node.dir ? { dir: node.dir } : {}) };
}

/** One writer per immutable input. Operation IDs are local to this projection,
 * including forward references, and are deliberately unrelated to source IDs. */
export class PlanWriter {
  readonly policy: ReaderPolicy;
  private readonly ops: Op[] = [];
  private readonly copies: ReaderPlan["copy"] = [];
  private readonly assets: ReaderPlan["assets"] = [];
  private readonly actions: ReaderPlan["actions"] = [];
  private readonly bindings: Record<string, ReaderBinding> = {};
  private readonly mapping: ContentProjection["map"] = [];
  private readonly diagnostics: ContentProjection["diagnostics"] = [];
  private readonly decisions = new Map<string, Decision>();
  private readonly resources = new Map<string, string>();
  private readonly targets = new Map<string, string>();
  private readonly depths = new Map<string, number>();
  readonly outline: ReaderPlan["outline"] = [];
  private nextOp = 0;
  private copyBytes = 0;

  constructor(readonly doc: ContentDocument, private readonly options: ReaderOptions) {
    this.policy = new ReaderPolicy(doc, options);
    for (const node of doc.body) this.decisions.set(node.id, { node: node.id, disposition: "shown" });
  }

  decide(node: string, disposition: Exclude<Decision["disposition"], "shown">, reason: string) {
    this.decisions.set(node, { node, disposition, reason });
  }

  warn(node: string, code: string, detail: string) {
    this.diagnostics.push({ node, code, detail, severity: "warning", stage: "project" });
  }

  copy(value: string): string {
    // Never deduplicate based on equal text. Distinct occurrences need independent
    // output locations, and changing a label must not change the control graph.
    // Charge before serializing: many empty references may use the same long
    // target number, and headings can concatenate several large text leaves.
    const bytes = utf8ByteCount(value);
    this.copyBytes += bytes;
    if (bytes > OUTPUT_LIMITS.maxStringBytes || this.copyBytes > OUTPUT_LIMITS.maxBytes) {
      throw new ReaderCompileError("PLAN_LIMIT", "Reader plan copy budget exceeded");
    }
    const id = "c" + this.copies.length;
    this.copies.push({ id, value });
    return id;
  }

  private bind(binding: ReaderBinding): string {
    const id = "b" + (this.actions.length + this.assets.length);
    this.bindings[id] = binding;
    return id;
  }

  action(binding: ReaderBinding): string {
    const id = "a" + this.actions.length;
    this.actions.push({ id, binding: this.bind(binding) });
    return id;
  }

  asset(binding: Extract<ReaderBinding, { type: "literal" | "resource" }>): string {
    if (binding.type === "resource") {
      const existing = this.resources.get(binding.resource);
      if (existing) return existing;
    }
    const id = "r" + this.assets.length;
    this.assets.push({ id, binding: this.bind(binding) });
    if (binding.type === "resource") this.resources.set(binding.resource, id);
    return id;
  }

  resource(id: string): string {
    return this.asset({ type: "resource", resource: id });
  }

  target(node: string): string {
    let id = this.targets.get(node);
    if (!id) {
      id = "u" + this.nextOp++;
      this.targets.set(node, id);
    }
    return id;
  }

  checkCapacity(count: number) {
    if (count > PLAN_LIMITS.maxOps - this.ops.length) {
      throw new ReaderCompileError("PLAN_LIMIT", "Reader plan operation budget exceeded");
    }
  }

  emit(node: string | undefined, op: Operation, mode: MapMode = "object", primary = true): string {
    this.checkCapacity(1);
    const id = node && primary ? this.target(node) : "u" + this.nextOp++;
    if (this.depths.has(id)) throw new ReaderCompileError("INVALID_REFERENCE", "Duplicate output target");
    let depth = 1;
    if ("children" in op) {
      const visit = (child: string) => {
        const childDepth = this.depths.get(child);
        if (!childDepth) throw new ReaderCompileError("INVALID_REFERENCE", "Unknown output child");
        depth = Math.max(depth, 1 + childDepth);
      };
      op.children.forEach(visit);
      if (op.op === "fold") op.summaryChildren?.forEach(visit);
    }
    if (depth > PLAN_LIMITS.maxDepth) throw new ReaderCompileError("PLAN_LIMIT", "Reader plan too deep");
    this.depths.set(id, depth);
    this.ops.push({ id, ...op });
    this.mapping.push({
      inputs: node ? [{ node }] : [],
      output: { kind: "node", path: id },
      mode: node ? mode : "generated",
    });
    return id;
  }

  box(node: string | undefined, element: Box["element"], style: Style, children: string[], props: BoxProps = {}) {
    if (node && this.policy.inactive.has(node)) {
      this.decide(node, "collapsed", "focus.locale-alternative");
      return this.emit(node, { op: "box", element, style, children, ...props, hidden: true });
    }
    return this.emit(node, { op: "box", element, style, children, ...props });
  }

  /** Exact source text, or an explicitly generated string when node is omitted. */
  text(value: string, node?: string) {
    return this.emit(node, { op: "text", copy: this.copy(value) }, "copy");
  }

  /** The output represents a source field, not a selectable text leaf. */
  field(node: string, value: string) {
    return this.emit(node, { op: "text", copy: this.copy(value) }, "normalize", false);
  }

  private cues(): ReaderPlan["cues"] {
    const cues: ReaderPlan["cues"] = [];
    for (const [id, relations] of this.policy.times) {
      const node = this.policy.nodes.get(id);
      const target = this.target(id);
      let convert: ReturnType<typeof scalarOffsets> | undefined;
      for (const { startMs, endMs, media, range } of relations) {
        const clock = this.resource(media);
        if (!range) {
          cues.push({ target, clock, startMs, endMs });
          continue;
        }
        if (node?.func !== "text" && node?.func !== "raw") {
          throw new ReaderCompileError("INVALID_REFERENCE", "Time range requires a text leaf");
        }
        convert ??= scalarOffsets(node.text);
        cues.push({ target, clock, startMs, endMs, utf16: convert(range) });
      }
    }
    return cues;
  }

  finish(root: string): CompiledReader {
    const { revision, documentId } = this.doc;
    const policy = this.policy.mode;
    const policyVersion = "3";
    const writerVersion = "1";
    const dependencies = sha256Hex(JSON.stringify([
      [...new Set(this.options.protectedNodes)].sort(), [...this.policy.inactive],
    ]));
    const projectionId = "p." + sha256Hex(JSON.stringify([documentId, revision, policy, policyVersion, writerVersion, dependencies]));
    const cues = this.cues();
    for (const id of this.targets.values()) {
      if (!this.depths.has(id)) throw new ReaderCompileError("INVALID_REFERENCE", "Missing output target");
    }
    const payload = { root, ops: this.ops, copy: this.copies, assets: this.assets, actions: this.actions, outline: this.outline, cues };
    const encoded = JSON.stringify(payload);
    if (utf8ByteCount(encoded) + 512 > OUTPUT_LIMITS.maxBytes) {
      throw new ReaderCompileError("PLAN_LIMIT", "Reader plan byte budget exceeded");
    }
    const outputIdentity = "sha256:" + sha256Hex(projectionId + "\n" + encoded + "\n" + JSON.stringify(this.bindings));
    const key = { documentId, revision, projectionId, outputIdentity };
    const plan: ReaderPlan = { schema: PLAN_SCHEMA, key, ...payload };
    const projection: ContentProjection = {
      schema: "content.projection.v1", ...key, target: "reader", policy, policyVersion, writerVersion, dependencies,
      state: this.diagnostics.length ? "partial" : "complete",
      map: this.mapping, decisions: [...this.decisions.values()], diagnostics: this.diagnostics,
    };
    return { plan, projection, bindings: this.bindings };
  }
}
