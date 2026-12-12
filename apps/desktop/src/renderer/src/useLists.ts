import { useCallback, useEffect, useRef, useState } from "react";
import type { ItemRecord, SourceRecord } from "../../shared/contracts";
import { read } from "./api";

export interface Lists {
  inbox: ItemRecord[];
  sourceItems: ItemRecord[] | undefined;
  queue: ItemRecord[];
  sources: SourceRecord[];
  loaded: boolean;
  /** The last load failure, if any: shown in the shell, never swallowed. */
  error: string | undefined;
  refresh: () => Promise<void>;
}

/** Inbox, Queue and Sources, loaded together: on mount, when the engine reports a change, and after every decision. */
export function useLists(sourceId: string | undefined): Lists {
  const [history, setHistory] = useState<{ id: string; items: ItemRecord[]; error?: string }>();
  const [inbox, setInbox] = useState<ItemRecord[]>([]);
  const [queue, setQueue] = useState<ItemRecord[]>([]);
  const [sources, setSources] = useState<SourceRecord[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);

  const [loaded, setLoaded] = useState(false);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const mine = ++generation.current;
    const [nextInbox, nextQueue, nextSources] = await Promise.allSettled([read.listInbox(), read.listQueue(), read.listSources()]);
    if (mine !== generation.current) return;
    if (nextInbox.status === "fulfilled") setInbox(nextInbox.value);
    if (nextQueue.status === "fulfilled") setQueue(nextQueue.value);
    if (nextSources.status === "fulfilled") setSources(nextSources.value);
    const failed = [nextInbox, nextQueue, nextSources].find((result) => result.status === "rejected");
    setError(failed ? (failed.reason instanceof Error ? failed.reason.message : "Could not load all lists.") : undefined);
    setLoaded(true);
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => read.onSourcesChanged(() => { void refresh(); }), [refresh]);

  // Every refresh replaces the Inbox snapshot. Keep history scoped to the active source.
  useEffect(() => {
    if (!sourceId) { setHistory(undefined); return; }
    let active = true;
    void read.listSourceItems(sourceId).then(
      (items) => { if (active) setHistory({ id: sourceId, items }); },
      (cause: unknown) => {
        if (active) setHistory({ id: sourceId, items: [], error: cause instanceof Error ? cause.message : "Could not load this source." });
      },
    );
    return () => { active = false; };
  }, [sourceId, inbox]);

  const current = history?.id === sourceId ? history : undefined;
  return { inbox, sourceItems: current?.items, queue, sources, loaded, error: error ?? current?.error, refresh };
}
