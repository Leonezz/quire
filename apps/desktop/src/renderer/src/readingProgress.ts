import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";

/** A material's Library summary. Exact per-view positions and playback state stay in their existing stores. */
export interface ReadingProgress {
  fraction: number;
  updatedAt: number;
  kind: "document" | "media";
  finished: boolean;
}

const STORAGE_KEY = "read:progress:v1";

function loadProgress(): Map<string, ReadingProgress> {
  const entries = new Map<string, ReadingProgress>();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return entries;
    for (const [id, entry] of Object.entries(JSON.parse(raw) as Record<string, ReadingProgress>)) {
      if (id && entry && (entry.kind === "document" || entry.kind === "media")
        && Number.isFinite(entry.fraction) && entry.fraction > 0 && entry.fraction <= 1
        && Number.isFinite(entry.updatedAt) && typeof entry.finished === "boolean") entries.set(id, entry);
    }
  } catch {
    // A damaged or inaccessible local index must not prevent opening the reader.
  }
  return entries;
}

let progress = loadProgress();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

const empty = new Map<string, ReadingProgress>();
const idle = () => () => {};

export function useReadingProgress(enabled = true): ReadonlyMap<string, ReadingProgress> {
  return useSyncExternalStore(enabled ? subscribe : idle, () => enabled ? progress : empty);
}

function publish(next: Map<string, ReadingProgress>) {
  progress = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(next)));
  } catch {
    // The in-memory index still works in private mode or when storage is full.
  }
  for (const listener of listeners) listener();
}

/** Returns a new entry only when progress changed. Completion survives reopening and scrolling back. */
export function rememberReadingProgress(id: string, kind: ReadingProgress["kind"], fraction: number, finished: boolean): ReadingProgress | undefined {
  if (!id || !Number.isFinite(fraction) || fraction <= 0) return;
  const current = progress.get(id);
  if (current?.kind === "media" && kind === "document") return;
  const updatedAt = Date.now();
  if (current?.kind === kind) {
    if (current.finished) return;
    // Avoid rewriting the index for every pixel or playback tick.
    if (!finished && Math.abs(current.fraction - fraction) < 0.01 && updatedAt - current.updatedAt < 5000) return;
  }
  const entry = { fraction: Math.min(1, fraction), kind, updatedAt, finished };
  publish(new Map(progress).set(id, entry));
  return entry;
}

/** A failed event may be retried, unless this entry was deleted or superseded meanwhile. */
export function undoReadingFinish(id: string, entry: ReadingProgress) {
  if (progress.get(id) === entry) publish(new Map(progress).set(id, { ...entry, finished: false }));
}

export function forgetReadingProgress(ids: readonly string[]) {
  if (!ids.some((id) => progress.has(id))) return;
  const next = new Map(progress);
  for (const id of ids) next.delete(id);
  publish(next);
}

/** Restoring a saved position, loading an image or jumping to a quote can all scroll without a reader gesture. */
export function useReadingIntent(root: RefObject<HTMLElement | null>, identity: string) {
  const intent = useRef(false);
  useEffect(() => {
    intent.current = false;
    const element = root.current;
    if (!element) return;
    const mark = () => { intent.current = true; };
    const events = ["wheel", "touchmove", "pointerdown", "keydown"];
    for (const name of events) element.addEventListener(name, mark, { passive: true, capture: true });
    return () => {
      for (const name of events) element.removeEventListener(name, mark, true);
    };
  }, [root, identity]);
  return intent;
}
