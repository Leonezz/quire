import type { Op, ReaderPlan } from "@read/content/plan";
import { PlanAssets, type AssetResolver } from "./assets";

export interface ReaderPlanSurfaceProps {
  /** Validated, immutable plan. Bindings belong to this exact output. */
  plan: ReaderPlan;
  /** The host decides what the handle authorizes, including internal jumps. */
  onAction?: (binding: string, gesture: { external: boolean }) => void;
  /** Returns an owned asset URL. Never pass a remote URL to the browser. */
  resolveAsset?: AssetResolver;
  /** Audio and video streams have a lifetime independent of themed images and posters. */
  resolveStream?: AssetResolver;
  hostAssetSchemes?: readonly string[];
  /** Only the formula and code adapters can ask for a literal. */
  getSource?: (binding: string) => string | undefined;
  eager?: boolean;
  onContentComplete?: () => void;
}

export function indexPlan(plan: ReaderPlan) {
  const ops = new Map(plan.ops.map((op) => [op.id, op]));
  const copy = new Map(plan.copy.map(({ id, value }) => [id, value]));
  const assets = new Map(plan.assets.map(({ id, binding }) => [id, binding]));
  const actions = new Map(plan.actions.map(({ id, binding }) => [id, binding]));
  return {
    op: (id: string) => ops.get(id)!,
    text: (id: string) => copy.get(id)!,
    asset: (id: string) => assets.get(id)!,
    action: (id: string) => actions.get(id)!,
  };
}

export type Runtime = ReturnType<typeof indexPlan> &
  Pick<ReaderPlanSurfaceProps, "onAction" | "getSource"> & {
    namespace: string;
    pool: PlanAssets;
    streams: PlanAssets;
    schedule: Map<string, number[]>;
  };

export function targetProps(runtime: Runtime, op: Op) {
  return { id: runtime.namespace + op.id, "data-reader-op": op.id };
}

/**
 * Incremental mounting crosses only explicitly declared flow boundaries.
 * A table, fold, list, or inline run always mounts as a complete unit.
 */
export function flowSchedule(root: string, index: ReturnType<typeof indexPlan>) {
  const ends = new Map<string, number[]>();
  let count = 0;
  function walk(id: string): number {
    const op = index.op(id);
    if (op.op !== "box" || (op.element !== "article" && op.element !== "main" && op.element !== "section") || !op.children.length) {
      return ++count;
    }
    const steps = op.children.map(walk);
    ends.set(id, steps);
    return count;
  }
  walk(root);
  return { count, ends };
}

export { PlanAssets };
