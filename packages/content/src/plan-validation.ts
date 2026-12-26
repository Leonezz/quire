import { PLAN_LIMITS, type Op, type ReaderPlan } from "./plan";

/** Source whitespace has a position, but cannot label a control on its own. */
export function hasVisibleCopy(value: string | undefined): boolean {
  return !!value?.trim();
}

function isBoundary(text: string, index: number) {
  if (index < 0 || index > text.length) return false;
  const previous = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  return !(previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff);
}

/** Independent checks on a structurally decoded plan. No document or host access. */
export function validateReaderPlan(plan: ReaderPlan): string[] {
  if (plan.ops.length > PLAN_LIMITS.maxOps) return ["op-limit"];
  const errors = new Set<string>();
  const ops = new Map(plan.ops.map((o) => [o.id, o]));
  const copy = new Map(plan.copy.map((c) => [c.id, c.value]));
  const assets = new Set(plan.assets.map((s) => s.id));
  const actions = new Set(plan.actions.map((s) => s.id));
  if (ops.size !== plan.ops.length || copy.size !== plan.copy.length ||
      assets.size !== plan.assets.length || actions.size !== plan.actions.length) errors.add("duplicate-id");

  const seen = new Set<string>();
  const path = new Set<string>();
  const usedAssets = new Set<string>();
  const usedActions = new Set<string>();
  const tableOf = new Map<string, string>();
  const requireCopy = (id: string | undefined) => {
    if (id !== undefined && !copy.has(id)) errors.add("slot");
  };
  const requireAsset = (id: string) => {
    if (!assets.has(id)) errors.add("asset");
    usedAssets.add(id);
  };

  function visit(id: string, interactiveParent?: Op, table?: string, parent?: Op): boolean {
    if (path.has(id)) { errors.add("cycle"); return false; }
    if (seen.has(id)) { errors.add("reuse"); return false; }
    if (path.size >= PLAN_LIMITS.maxDepth) { errors.add("depth"); return false; }
    const op = ops.get(id);
    if (!op) { errors.add("unbound"); return false; }
    seen.add(id);
    path.add(id);
    let visibleOnFailure = false;
    let interactive = interactiveParent;
    switch (op.op) {
      case "box":
        requireCopy(op.name);
        requireCopy(op.description);
        if (op.element === "table") table = id;
        if (op.element === "tr" && (parent?.op !== "box" ||
            !["table", "thead", "tbody", "tfoot"].includes(parent.element))) errors.add("cell-parent");
        if (["thead", "tbody", "tfoot"].includes(op.element) &&
            (parent?.op !== "box" || parent.element !== "table")) errors.add("cell-parent");
        break;
      case "text":
        requireCopy(op.copy);
        visibleOnFailure = hasVisibleCopy(copy.get(op.copy));
        break;
      case "control":
        if (interactiveParent) errors.add("nested");
        if (!actions.has(op.action)) errors.add("action");
        usedActions.add(op.action);
        requireCopy(op.name);
        requireCopy(op.title);
        if (!hasVisibleCopy(copy.get(op.name))) errors.add("missing-name");
        interactive = op;
        visibleOnFailure = op.nameDisplay === "after";
        break;
      case "fold":
        if (interactiveParent) errors.add("nested");
        requireCopy(op.summary);
        for (const child of op.summaryChildren ?? []) visit(child, op, table, op);
        break;
      case "image":
        requireAsset(op.asset);
        if (op.retry && interactiveParent) errors.add("nested");
        requireCopy(op.alt);
        requireCopy(op.title);
        if (op.onError.kind !== "omit") {
          requireCopy(op.onError.copy);
          if (op.onError.kind === "label" && interactiveParent?.op === "control" &&
              copy.get(op.onError.copy) !== copy.get(interactiveParent.name)) errors.add("loss");
          visibleOnFailure = hasVisibleCopy(copy.get(op.onError.copy));
        }
        break;
      case "surface":
        requireCopy(op.failure);
        requireCopy(op.label);
        requireCopy(op.syntax);
        requireAsset(op.asset);
        if (op.poster) requireAsset(op.poster);
        if (interactiveParent && ["audio", "video", "code-highlighter"].includes(op.adapter)) errors.add("nested");
        visibleOnFailure = hasVisibleCopy(copy.get(op.failure));
        break;
      case "cell":
        if (!table || parent?.op !== "box" || parent.element !== "tr") errors.add("cell-parent");
        if (table) tableOf.set(id, table);
        if (op.colSpan > PLAN_LIMITS.maxColSpan || op.rowSpan > PLAN_LIMITS.maxRowSpan) errors.add("span");
        break;
      case "break": break;
    }
    if ("children" in op) {
      for (const child of op.children) {
        // Always visit the remaining children, even if the control already has a visible label.
        if (visit(child, interactive, table, op)) visibleOnFailure = true;
      }
    }
    if (op.op === "control" && !visibleOnFailure) errors.add("loss");
    path.delete(id);
    return visibleOnFailure;
  }
  visit(plan.root);
  if (seen.size !== ops.size) errors.add("orphan");
  for (const op of plan.ops) {
    if (op.op !== "cell") continue;
    for (const ref of op.headers) {
      const header = ops.get(ref);
      if (header?.op !== "cell" || header.as !== "th" || header.id === op.id ||
          tableOf.get(ref) !== tableOf.get(op.id)) errors.add("header-map");
    }
  }
  for (const entry of plan.outline) {
    if (!ops.has(entry.target)) errors.add("outline");
    requireCopy(entry.label);
    requireCopy(entry.summary);
  }
  for (const cue of plan.cues) {
    const op = ops.get(cue.target);
    if (!op || !assets.has(cue.clock) || cue.startMs >= cue.endMs) errors.add("cue");
    usedAssets.add(cue.clock);
    if (cue.utf16) {
      const { start, end } = cue.utf16;
      const text = op?.op === "text" ? copy.get(op.copy) : undefined;
      if (text === undefined || start >= end || !isBoundary(text, start) || !isBoundary(text, end)) errors.add("cue");
    }
  }
  // The host also inspects the slots to expose available commands. Stale slots
  // must not advertise an action or grant access to an asset no op requested.
  if (plan.actions.some((slot) => !usedActions.has(slot.id))) errors.add("action");
  if (plan.assets.some((slot) => !usedAssets.has(slot.id))) errors.add("asset");
  return [...errors];
}
