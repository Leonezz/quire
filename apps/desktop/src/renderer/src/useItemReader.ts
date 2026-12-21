import { useCallback, useEffect, useRef, useState } from "react";
import { documentReadingPositionKey } from "@read/reader";
import { loadReaderState, readerStateKey, saveReaderState } from "@read/reader-pdf";
import type { ItemDecision, ItemRecord, MaterialRecord } from "../../shared/contracts";
import { read } from "./api";
import { blocksBackgroundShortcut, isTypingTarget } from "./format";
import { mediaStore } from "./mediaStore";
import { forgetReadingProgress } from "./readingProgress";

export interface ReaderTarget { itemId: string; materialId: string; material?: MaterialRecord }
export interface ReadFailure { itemId: string; message: string; action: "read" | "keep" }
/** A decision (queue / dismiss / …) that did not go through, tied to its item so it never shows on another. */
export interface DecisionError { itemId: string; message: string }
/** The last item kept from this list: the preview pane says so and offers the Library. */
export interface KeptNotice { itemId: string; materialId: string; title: string }
export type ItemBusy = "read" | "keep" | ItemDecision;

/** The row to land on when `id` leaves the list: the next one, or the previous when it was last. */
export function neighbourOf(ids: readonly string[], id: string): string | undefined {
  const index = ids.indexOf(id);
  if (index < 0) return ids[0];
  return ids[index + 1] ?? ids[index - 1];
}

/** Rewind every view of this material before mounting the reader. Keep PDF display preferences. */
function restartReading(materialId: string) {
  mediaStore.resetForReread(materialId);
  forgetReadingProgress([materialId]);
  try {
    const documents = documentReadingPositionKey(`${materialId}:`);
    const pdfs = readerStateKey(`${materialId}:`);
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(documents)) localStorage.removeItem(key);
      if (key.startsWith(pdfs)) saveReaderState(key, { ...loadReaderState(key), page: 1, pageOffset: 0 });
    }
  } catch {
    // As in the reader, unavailable local storage must not prevent opening an item.
  }
}

interface Options {
  /** Every row id in display order (across groups). */
  orderedIds: readonly string[];
  selectedId: string | undefined;
  onSelect: (id: string | undefined) => void;
  refresh: () => Promise<void>;
  /** Whether reading removes the item from this list (Inbox: yes; Queue: it stays, under Continue). */
  leavesOnRead: boolean;
  /** Whether keeping removes the item from this list (Inbox: yes, kept counts as decided; Queue: it stays queued). */
  leavesOnKeep: boolean;
  /** Letter shortcuts to decisions, e.g. { q: "queue", e: "dismiss" }. */
  shortcuts: Partial<Record<string, ItemDecision>>;
  /** Read Later's Finished group. Opening the same item from source history should just resume it. */
  finished?: readonly ItemRecord[];
  /** An already-materialized target for the currently selected row (e.g. an opened item in Source view). */
  autoReading?: ReaderTarget | undefined;
}

/**
 * The Inbox / Queue loop shared by both views: Read now (embedded reader on the right, or the
 * failure shown inline), Keep (k: into the library without reading), decisions that move the
 * selection on, and the keyboard map (Enter / letters / ↓ ↑) while focus is not in a text field
 * and the reader is closed.
 */
export function useItemReader({ orderedIds, selectedId, onSelect, refresh, leavesOnRead, leavesOnKeep, shortcuts, finished, autoReading }: Options) {
  const [manualReading, setManualReading] = useState<ReaderTarget | undefined>(undefined);
  const [closedItemId, setClosedItemId] = useState<string | undefined>(undefined);
  const reading = manualReading ?? (autoReading && closedItemId !== autoReading.itemId ? autoReading : undefined);
  const [failure, setFailure] = useState<ReadFailure | undefined>(undefined);
  const [kept, setKept] = useState<KeptNotice | undefined>(undefined);
  const [decisionError, setDecisionError] = useState<DecisionError | undefined>(undefined);
  const [dismissed, setDismissed] = useState<{ id: string; title: string; error?: string }>();
  const [busy, setBusy] = useState<ItemBusy | undefined>(undefined);
  const listRef = useRef<HTMLDivElement>(null);
  const focusPending = useRef(false);

  useEffect(() => {
    if (closedItemId !== undefined && selectedId !== closedItemId) {
      setClosedItemId(undefined);
    }
  }, [closedItemId, selectedId]);

  const closeReader = useCallback(() => {
    setManualReading(undefined);
    setFailure(undefined);
    if (autoReading) setClosedItemId(autoReading.itemId);
  }, [autoReading]);
  /** A selection made by the user: the reader gives way to the preview, the kept notice and any decision error are over. */
  const select = useCallback((id: string | undefined) => {
    onSelect(id);
    setManualReading(undefined);
    setFailure(undefined);
    setClosedItemId(undefined);
    setKept(undefined);
    setDecisionError(undefined);
  }, [onSelect]);

  const readNow = useCallback(async (id: string) => {
    if (busy || reading?.itemId === id) return;
    const restart = finished?.some((item) => item.id === id) ?? false;
    if (!restart && autoReading?.itemId === id) {
      setClosedItemId(undefined);
      setFailure(undefined);
      setDecisionError(undefined);
      return;
    }
    setBusy("read"); setFailure(undefined); setDecisionError(undefined);
    try {
      const result = await read.readItem(id, restart);
      if (!result.ok) { setFailure({ itemId: id, message: result.message, action: "read" }); return; }
      if (restart) restartReading(result.material.id);
      setClosedItemId(undefined);
      setManualReading({ itemId: id, materialId: result.material.id, material: result.material });
      if (leavesOnRead) onSelect(neighbourOf(orderedIds, id));
      await refresh();
    } catch (cause: unknown) {
      setFailure({ itemId: id, message: cause instanceof Error ? cause.message : "Could not open this item.", action: "read" });
    } finally { setBusy(undefined); }
  }, [autoReading, busy, finished, leavesOnRead, onSelect, orderedIds, reading, refresh]);

  const keep = useCallback(async (id: string) => {
    setBusy("keep"); setFailure(undefined); setDecisionError(undefined); setKept(undefined);
    try {
      const result = await read.keepItem(id);
      if (!result.ok) { setFailure({ itemId: id, message: result.message, action: "keep" }); return; }
      setKept({ itemId: id, materialId: result.material.id, title: result.material.title });
      if (reading?.itemId === id) closeReader();
      if (leavesOnKeep) onSelect(neighbourOf(orderedIds, id));
      await refresh();
    } catch (cause: unknown) {
      setFailure({ itemId: id, message: cause instanceof Error ? cause.message : "Could not keep this item.", action: "keep" });
    } finally { setBusy(undefined); }
  }, [closeReader, leavesOnKeep, onSelect, orderedIds, reading, refresh]);

  const decide = useCallback(async (id: string, decision: ItemDecision) => {
    setBusy(decision); setDecisionError(undefined);
    try {
      const updated = await read.decideItem(id, decision);
      if (decision === "dismiss" && updated) setDismissed({ id, title: updated.title });
      if (reading?.itemId === id) closeReader();
      onSelect(neighbourOf(orderedIds, id));
      await refresh();
    } catch (cause: unknown) {
      setDecisionError({ itemId: id, message: cause instanceof Error ? cause.message : `Could not ${decision} this item.` });
    } finally { setBusy(undefined); }
  }, [closeReader, onSelect, orderedIds, reading, refresh]);

  useEffect(() => {
    if (!dismissed || dismissed.error || busy) return;
    const timeout = window.setTimeout(() => setDismissed(undefined), 8000);
    return () => window.clearTimeout(timeout);
  }, [dismissed, busy]);
  const undoDismiss = async () => {
    if (!dismissed || busy) return;
    setBusy("undismiss");
    try {
      await read.decideItem(dismissed.id, "undismiss");
      setDismissed(undefined);
      await refresh();
    } catch (cause) {
      setDismissed({ ...dismissed, error: cause instanceof Error ? cause.message : "Could not restore this item." });
    } finally { setBusy(undefined); }
  };

  const move = useCallback((delta: 1 | -1) => {
    if (orderedIds.length === 0) return;
    const index = selectedId ? orderedIds.indexOf(selectedId) : -1;
    const next = orderedIds[Math.min(orderedIds.length - 1, Math.max(0, index + delta))];
    if (next && next !== selectedId) { focusPending.current = true; select(next); }
  }, [orderedIds, selectedId, select]);

  // The selected row stays in view; after ↓ / ↑ from outside the grid it also takes focus so the grid continues from it.
  // Skip while reading so opening an item does not scroll or focus the neighbour it moved selection onto.
  useEffect(() => {
    if (reading) return;
    const row = listRef.current?.querySelector<HTMLElement>('[role="row"][aria-selected="true"]');
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    if (focusPending.current) { focusPending.current = false; row.focus(); }
  }, [selectedId, orderedIds, reading]);

  // Escape while focus is on a row: the grid consumes it before the reader's own listener, so it is
  // taken in the capture phase here. From anywhere else the reader handles it (inspector first, then back).
  useEffect(() => {
    if (!reading) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || blocksBackgroundShortcut(event) || document.querySelector("[data-drawer]") || !(event.target instanceof Node) || !listRef.current?.contains(event.target)) return;
      event.preventDefault(); event.stopPropagation(); closeReader();
    };
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, [reading, closeReader]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (reading || busy || isTypingTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey || blocksBackgroundShortcut(event)) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const onControl = target?.closest("button, a, [role='button'], [role='option'], [role='tab'], [role='menuitem']") !== null;
      const inGrid = target?.closest("[role='grid']") !== null;
      // ↓ / ↑ move the selection from anywhere but a row (the grid moves its own focus) or a control.
      if (event.key === "ArrowDown" && !inGrid && !onControl) { event.preventDefault(); move(1); return; }
      if (event.key === "ArrowUp" && !inGrid && !onControl) { event.preventDefault(); move(-1); return; }
      if (!selectedId || event.repeat) return;
      // Enter on a focused row is the list's own action (onAction); on a control it is that control's.
      if (event.key === "Enter" && !inGrid && !onControl) { event.preventDefault(); void readNow(selectedId); return; }
      if (event.key === "k") { event.preventDefault(); void keep(selectedId); return; }
      const decision = shortcuts[event.key];
      if (decision) { event.preventDefault(); void decide(selectedId, decision); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, decide, keep, move, readNow, reading, selectedId, shortcuts]);

  return { reading, failure, decisionError, busy, kept, dismissed, undoDismiss, listRef, select, readNow, keep, decide, closeReader };
}
