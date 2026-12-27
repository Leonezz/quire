import { formulaChoice, inactiveLocales, type ReaderOptions } from "./compiler/policy";
import type { ContentDocument, FormulaForm, MetadataField, Table } from "./document";
import { PLAN_LIMITS, type Op, type ReaderPlan } from "./plan";
import type { ContentProjection, ReaderBinding } from "./projection";
import { actionable, checkReaderBindings, type ReaderIndex } from "./reader-bindings";
import { walkContent, type ContentNode } from "./semantic";

type Disposition = ContentProjection["decisions"][number]["disposition"];

/** Auxiliary operations (a speaker label, a caption, a seek button, a table row)
 * must not stand in for the containing object or become its navigation target. */
function primaryOp(
  n: ContentNode | undefined, parent: ContentNode | undefined, form: FormulaForm | undefined,
  op: Op, disposition: Disposition | undefined,
): boolean {
  if (form) {
    if (form.format === "image") return op.op === "image";
    if (form.format === "text") return op.op === "box";
    return op.op === "surface";
  }
  if (!n) {
    if (parent?.func === "q.metadata") return op.op === "box" && op.element === "dd";
    if (parent?.func === "table") return op.op === "box" && op.element === "tbody";
    return op.op === "box"; // term entry or alternative variant
  }
  switch (n.func) {
    case "text": return op.op === "text";
    case "raw": return op.op === "text" || (n.block && op.op === "surface");
    case "image": return op.op === "image";
    case "q.media": return op.op === "surface";
    case "linebreak": return op.op === "break" && op.kind === "line";
    case "q.divider": return op.op === "break" && op.kind === "rule";
    case "link": case "ref":
      return actionable(n.dest) ? op.op === "control" : op.op === "box" && op.style === "unresolved";
    case "q.disclosure": return op.op === "fold" || op.op === "box";
    case "q.actions": case "q.aside": return disposition === "collapsed" ? op.op === "fold" : op.op === "box";
    case "figure": return op.op === "box" && op.element === "figure";
    case "q.utterance": return op.op === "box" && op.element === "section";
    case "table": return op.op === "box" && op.element === "table";
    case "table.cell": return op.op === "cell";
    default: return op.op === "box";
  }
}

function expectedDecision(n: ContentNode | undefined): Disposition {
  if (n?.func === "q.unresolved") return n.fallback ? "fallback" : "unavailable";
  if (n?.func === "q.ext" || n?.func === "q.inline-ext") return "fallback";
  if ((n?.func === "link" || n?.func === "ref") && !actionable(n.dest)) return "unavailable";
  return "shown";
}

/** These source fields are their own content. A surviving container is not
 * sufficient if, for instance, its only explanation of missing data is gone. */
function fieldValues(n: ContentNode | undefined, form: FormulaForm | undefined): string[] {
  if (form?.format === "text") return [form.value];
  if (!n) return [];
  if (n.func === "q.unresolved") return [n.summary];
  if (n.func === "q.utterance" && n.speaker) return [n.speaker];
  const values: string[] = [];
  if (n.numberText && ["par", "heading", "figure", "math.equation", "q.footnote", "q.bib-entry"].includes(n.func)) {
    values.push(n.numberText);
  }
  if (n.func === "q.bib-entry" && n.doi) values.push(n.doi);
  return values;
}

function checkOrderAndVisibility(
  plan: ReaderPlan, ops: Map<string, Op>, index: ReaderIndex, owners: Map<string, string | undefined>,
  hiddenBy: Map<string, string | undefined>, errors: Set<string>,
) {
  const { nodes, mapped, primary } = index;
  const order = nodes.keys();
  const seen = new Set<string>();
  type Grid = { table: Table; row: number };
  function visit(id: string, depth: number, owner?: string, hidden?: string, grid?: Grid) {
    const op = ops.get(id);
    if (!op || depth >= PLAN_LIMITS.maxDepth || seen.has(id)) { errors.add("map"); return; }
    seen.add(id);
    const source = mapped.get(id);
    const node = source ? nodes.get(source) : undefined;
    if (source) {
      const main = primary.get(source) === id;
      // A generated wrapper is transparent. An auxiliary row representing the
      // folded group itself is allowed inside the group's closed body.
      if (hiddenBy.get(source) !== hidden && (main || hidden !== source)) errors.add("visibility");
      if (main && node) {
        if (order.next().value !== source || owners.get(source) !== owner) errors.add("order");
        owner = source;
        if (node.func === "table") grid = { table: node, row: -1 };
        if (node.func === "table.cell" && node.y !== grid?.row) errors.add("span");
      } else if (node && owner !== source) errors.add("order");
    }
    if (op.op === "box" && grid) {
      if (op.element === "tr") grid.row++;
      if (op.element === "thead" || op.element === "tbody" || op.element === "tfoot") {
        const start = grid.row + 1;
        const end = start + op.children.length;
        const bodyEnd = grid.table.rows - grid.table.footRows;
        if (op.element === "thead" ? start !== 0 || end !== grid.table.headRows
          : op.element === "tfoot" ? start !== bodyEnd || end !== grid.table.rows
          : start < grid.table.headRows || end > bodyEnd) errors.add("span");
      }
    }
    if (op.op === "box" && op.hidden) hidden = source;
    if (op.op === "fold") {
      // Summary content stays visible when this fold is closed. An enclosing
      // closed fold still limits visibility for both summary and body.
      for (const child of op.summaryChildren ?? []) visit(child, depth + 1, owner, hidden, grid);
      if (op.initial === "closed") hidden = source;
    }
    if ("children" in op) for (const child of op.children) visit(child, depth + 1, owner, hidden, grid);
    // Even rows wholly occupied by a preceding rowspan need their own tr.
    if (op.op === "box" && op.element === "table" && grid && grid.row + 1 !== grid.table.rows) errors.add("span");
  }
  visit(plan.root, 0);
  if (seen.size !== ops.size || !order.next().done) errors.add("coverage");
}

/**
 * Check the join between an immutable document and one reader output. Runs in the host,
 * never inside the component that paints an op. Both inputs have already been decoded.
 * Pass the same options as the compiler when a host protects additional annotation targets.
 */
export function validateReaderProjection(
  doc: ContentDocument, plan: ReaderPlan, projection: ContentProjection,
  bindings: Readonly<Record<string, ReaderBinding>>, options: ReaderOptions = {},
): string[] {
  const errors = new Set<string>();
  if (doc.documentId !== plan.key.documentId || doc.revision !== plan.key.revision ||
      projection.documentId !== doc.documentId || projection.revision !== doc.revision ||
      projection.projectionId !== plan.key.projectionId || projection.outputIdentity !== plan.key.outputIdentity ||
      projection.target !== "reader" || (options.policy && options.policy !== projection.policy)) errors.add("identity");

  const nodes = new Map<string, ContentNode>();
  const parents = new Map<string, string | undefined>();
  const owners = new Map<string, string | undefined>();
  const fields = new Map<string, MetadataField>();
  const forms = new Map<string, FormulaForm>();
  const summaries = new Set<string>();
  const targets = new Set(options.protectedNodes);
  const headings: string[] = [];
  if (doc.meta.titleNode) targets.add(doc.meta.titleNode);
  for (const { dest } of doc.meta.companions ?? []) if (dest.kind === "node") targets.add(dest.target);
  for (const r of doc.relations) {
    targets.add(r.from);
    if ("to" in r) targets.add(r.to);
  }
  function register({ id }: { id: string }, parent?: string) {
    parents.set(id, parent);
    // Structural records have no independent content box. A media fallback
    // is painted beside its native surface, not inside the player.
    const n = parent && nodes.get(parent);
    owners.set(id, n && n.func !== "q.media" ? parent : parent && owners.get(parent));
  }
  walkContent(doc.body, (n, parent) => {
    register(n, parent);
    nodes.set(n.id, n);
    if (n.func === "heading" && n.id !== doc.meta.titleNode) headings.push(n.id);
    if (n.func === "q.metadata") for (const field of n.fields) fields.set(field.id, field);
    if (n.func === "math.equation") for (const form of n.forms) forms.set(form.id, form);
    if (n.func === "q.disclosure") for (const part of n.summary) summaries.add(part.id);
    if ("dest" in n && n.dest?.kind === "node") {
      targets.add(n.dest.target);
      if (n.func === "ref" && n.kind === "footnote") targets.add(n.id);
    }
  }, register);

  const evidence = new Map(doc.provenance.filter((e) => e.outcome === "mapped" || e.outcome === "merged")
    .map((e) => [e.id, new Set(e.targets)]));
  const verified = new Set<string>();
  for (const a of doc.assessments) {
    const sponsor = nodes.get(a.node)?.func === "q.aside";
    if (a.field !== "purpose" && !(sponsor && a.field === "role")) continue;
    if (a.confidence !== "high" || !a.evidence.some((key) => evidence.get(key)?.has(a.node))) targets.add(a.node);
    else if (a.field === (sponsor ? "role" : "purpose")) verified.add(a.node);
  }
  const protectedIds = new Set<string>();
  for (const target of targets) {
    let id: string | undefined = target;
    while (id && !protectedIds.has(id)) {
      protectedIds.add(id);
      id = parents.get(id);
    }
  }

  const ops = new Map(plan.ops.map((o) => [o.id, o]));
  const copy = new Map(plan.copy.map((c) => [c.id, c.value]));
  const mapped = new Map<string, string | undefined>();
  const primary = new Map<string, string>();
  const values = new Map<string, string[]>();
  const decisions = new Map(projection.decisions.map((d) => [d.node, d.disposition]));
  const known = (id: string) => parents.has(id) || id === doc.meta.id;
  if (decisions.size !== projection.decisions.length || doc.body.some((n) => !decisions.has(n.id)) ||
      projection.decisions.some((d) => !known(d.node))) errors.add("decision");

  for (const { inputs, output, mode } of projection.map) {
    // This reader maps a whole op to one source, or explicitly generates it.
    // A partial range or extra input would claim coverage the host cannot resolve.
    if (output.kind !== "node" || output.range || inputs.length !== (mode === "generated" ? 0 : 1) ||
        inputs.some((t) => t.range || !known(t.node)) || mapped.has(output.path)) {
      errors.add("map");
      continue;
    }
    const op = ops.get(output.path);
    if (!op) { errors.add("map"); continue; }
    const source = inputs[0]?.node;
    mapped.set(op.id, source);
    if (!source) continue;
    const n = nodes.get(source);
    const parentId = parents.get(source);
    const parent = parentId ? nodes.get(parentId) : undefined;
    if (mode === "copy" || (op.op === "text" && (n?.func === "text" || n?.func === "raw"))) {
      if (mode !== "copy" || (n?.func !== "text" && n?.func !== "raw") ||
          op.op !== "text" || copy.get(op.copy) !== n.text) errors.add("copy");
    } else if (mode !== (op.op === "text" ? "normalize" : "object")) errors.add("map");
    else if (op.op === "text") {
      const value = copy.get(op.copy);
      if (value === undefined) errors.add("copy");
      else if (values.has(source)) values.get(source)!.push(value);
      else values.set(source, [value]);
    }
    if (source !== doc.meta.id && primaryOp(n, parent, forms.get(source), op, decisions.get(source))) {
      if (primary.has(source)) errors.add("coverage");
      primary.set(source, op.id);
    }
  }
  if (mapped.size !== ops.size) errors.add("map");

  const hiddenBy = new Map<string, string | undefined>();
  const inactive = projection.policy === "focus"
    ? inactiveLocales(nodes.values(), parents, protectedIds, options.locales) : new Set<string>();
  for (const [id, parent] of parents) {
    const hidden = parent && decisions.get(parent) === "collapsed" && !summaries.has(id)
      ? parent : parent && hiddenBy.get(parent);
    hiddenBy.set(id, hidden);
    const decision = decisions.get(id);
    const n = nodes.get(id);
    const target = primary.get(id);
    if (decision === "suppressed") {
      const eq = parent ? nodes.get(parent) : undefined;
      const choice = eq?.func === "math.equation" && formulaChoice(eq, "reader");
      if (!choice || choice.form.id === id ||
          protectedIds.has(id) || target) errors.add("visibility");
      continue;
    }
    if (!target) errors.add("coverage");
    const expected = fieldValues(n, forms.get(id));
    if (expected.length) {
      const actual = values.get(id);
      if (actual?.length !== expected.length || expected.some((value) => !actual.includes(value))) errors.add("copy");
    }
    if (decision === "shown" && hidden) errors.add("visibility");
    const op = target ? ops.get(target) : undefined;
    const localized = op?.op === "box" && !!op.hidden;
    if (localized !== inactive.has(id)) errors.add("visibility");
    const closed = localized || (op?.op === "fold" && op.initial === "closed");
    if (closed !== (decision === "collapsed")) errors.add("visibility");
    if (!closed && (decision ?? "shown") !== expectedDecision(n)) errors.add("decision");
  }

  for (const op of plan.ops) {
    const source = mapped.get(op.id);
    const n = source ? nodes.get(source) : undefined;
    if (op.op === "box" && op.hidden && (!source || primary.get(source) !== op.id)) errors.add("visibility");
    if (op.op === "cell") {
      if (n?.func !== "table.cell" || n.rowspan !== op.rowSpan || n.colspan !== op.colSpan ||
          n.header !== (op.as === "th") || n.scope !== op.scope || n.align !== op.align) errors.add("span");
      if (n?.func !== "table.cell" || (n.headers?.length ?? 0) !== op.headers.length ||
          op.headers.some((key, i) => primary.get(n.headers?.[i] ?? "") !== key)) errors.add("header-map");
    } else if (op.op === "box" && op.element === "dd" && source) {
      if (fields.get(source)?.state === "pending" && op.style === "positive") errors.add("tone");
    } else if (op.op === "fold") {
      const authored = n?.func === "q.disclosure";
      const sponsor = n?.func === "q.aside" && n.role === "sponsor";
      const share = n?.func === "q.actions" && n.purpose === "share" &&
        n.items.every((item) => item.purpose === "share" && item.dest.kind !== "unresolved");
      if (!source || primary.get(source) !== op.id || (!authored && !(sponsor || share)) ||
          (op.initial === "closed" && (protectedIds.has(source) || projection.policy !== "focus" ||
            (!authored && !verified.has(source))))) errors.add("visibility");
    }
  }
  if (headings.length !== plan.outline.length || plan.outline.some((item, i) => {
    const heading = nodes.get(headings[i]!);
    return heading?.func !== "heading" || heading.level !== item.level || primary.get(heading.id) !== item.target;
  })) errors.add("outline");
  const index = { nodes, parents, forms, primary, mapped, copy };
  checkOrderAndVisibility(plan, ops, index, owners, hiddenBy, errors);
  checkReaderBindings(doc, plan, index, bindings, errors);
  return [...errors];
}
