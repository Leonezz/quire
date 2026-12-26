import type { ReaderPlan } from "@read/content/plan";
import { findPlanTarget } from "@read/reader";

export interface OutlineEntry {
  id: string;
  label: string;
  level: number;
  summary?: string | undefined;
}

/** Labels and hierarchy are compiler output. A folded chapter is still addressable. */
export function outlineOf(plan: ReaderPlan): OutlineEntry[] {
  const copy = new Map(plan.copy.map(({ id, value }) => [id, value]));
  return plan.outline.map(({ target, label, level, summary }) => ({
    id: target, level, label: copy.get(label)!,
    ...(summary ? { summary: copy.get(summary) } : {}),
  }));
}

export function sectionForRange(root: HTMLElement, outline: readonly OutlineEntry[], range: Range) {
  if (!root.contains(range.startContainer)) return;
  const start = range.cloneRange();
  start.collapse(true);
  const path: OutlineEntry[] = [];
  for (const entry of outline) {
    const element = findPlanTarget(root, entry.id);
    if (!element) continue;
    if (start.comparePoint(element, 0) > 0) break;
    while (path.length && path.at(-1)!.level >= entry.level) path.pop();
    path.push(entry);
  }
  return path.slice(-3).map((entry) => entry.label).join(" › ") || undefined;
}
