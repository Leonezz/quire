import { useCallback, useMemo, useRef, useState } from "react";
import type { ItemRecord } from "../../shared/contracts";
import { read } from "./api";
import { useReadingProgress } from "./readingProgress";

/** `moved` placed before or after `target` in `ids`; the rest keeps its order. */
export function reorderIds(ids: readonly string[], moved: readonly string[], target: string, position: "before" | "after"): string[] {
  const rest = ids.filter((id) => !moved.includes(id));
  const at = rest.indexOf(target);
  if (at < 0) return [...rest, ...moved];
  const index = position === "before" ? at : at + 1;
  return [...rest.slice(0, index), ...moved, ...rest.slice(index)];
}

/** `items` in the order `ids` gives; anything `ids` does not name keeps its place at the end. */
export function orderBy(items: readonly ItemRecord[], ids: readonly string[]): ItemRecord[] {
  const rank = new Map(ids.map((id, index) => [id, index]));
  return [...items].sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
}

export type Reorder = (moved: string[], target: string, position: "before" | "after") => void;

/**
 * The queue's order while reorders are in flight. Each drop is applied locally at once and sent
 * with a request generation: a second drop before the first has been saved starts from the local
 * order (not the stale server list), and only the latest save's refresh may hand the order back
 * to the server list — so a fast double reorder never loses a move.
 */
export function useQueueOrder(items: readonly ItemRecord[], refresh: () => Promise<void>) {
  const [pending, setPending] = useState<readonly string[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const generation = useRef(0);
  const progress = useReadingProgress();
  const groups = useMemo(() => {
    const continuing: ItemRecord[] = [];
    const upNext: ItemRecord[] = [];
    const finished: ItemRecord[] = [];
    for (const item of pending ? orderBy(items, pending) : items) {
      const entry = item.materialId ? progress.get(item.materialId) : undefined;
      if (item.finishedAt || entry?.finished) finished.push(item);
      else if (item.openedAt || entry) continuing.push(item);
      else upNext.push(item);
    }
    const orderedIds = [...continuing, ...upNext, ...finished].map((item) => item.id);
    return { continuing, upNext, finished, orderedIds };
  }, [items, pending, progress]);

  const persist = useCallback((order: string[]) => {
    const mine = ++generation.current;
    setPending(order); setError(undefined);
    read.reorderQueue(order)
      .then(async () => { await refresh(); if (generation.current === mine) setPending(undefined); })
      .catch((cause: unknown) => {
        if (generation.current !== mine) return;
        setPending(undefined);
        setError(cause instanceof Error ? cause.message : "Could not save the new order.");
      });
  }, [refresh]);

  // Each group has its own drag targets. The engine still requires every queued id, exactly once.
  const reorder: Reorder = useCallback((moved, target, position) => {
    persist(reorderIds(groups.orderedIds, moved, target, position));
  }, [groups.orderedIds, persist]);
  return { ...groups, reorder, error };
}
