import { useCallback, useEffect, useState } from "react";
import type { ItemRecord, SourceRecord } from "../../shared/contracts";
import { read } from "./api";

export interface Lists {
  inbox: ItemRecord[];
  sourceItems: ItemRecord[] | undefined;
  queue: ItemRecord[];
  sources: SourceRecord[];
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

  const refresh = useCallback(async () => {
    try {
      const [nextInbox, nextQueue, nextSources] = await Promise.all([read.listInbox(), read.listQueue(), read.listSources()]);
      setInbox(nextInbox); setQueue(nextQueue); setSources(nextSources); setError(undefined);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not load the lists.");
    }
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
  return { inbox, sourceItems: current?.items, queue, sources, error: error ?? current?.error, refresh };
}
