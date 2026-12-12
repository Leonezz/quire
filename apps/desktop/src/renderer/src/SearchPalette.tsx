import { useEffect, useRef, useState } from "react";
import { Button, CommandPalette, Sheet, SheetDialog, SheetFooter, type CommandPaletteItem } from "@read/ui";
import type { ItemRecord, SearchHit } from "../../shared/contracts";
import { read } from "./api";

const DEBOUNCE_MS = 120;
const keyOf = (hit: SearchHit) => `${hit.kind}:${hit.id}`;

/** A result outside the visible list stays addressable without changing its read or dismissed state. */
export function HistoryPreview({ item, onClose, onOpen, onRefresh }: {
  item: ItemRecord; onClose: () => void; onOpen: (materialId: string) => void; onRefresh: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const act = async (restore: boolean) => {
    setBusy(true); setError(undefined);
    try {
      if (restore) {
        await read.decideItem(item.id, "undismiss");
        await onRefresh();
        onClose();
      } else {
        const result = await read.readItem(item.id);
        if (!result.ok) { setError(result.message); return; }
        await onRefresh();
        onOpen(result.material.id);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open this item.");
    } finally { setBusy(false); }
  };
  return (
    <Sheet isOpen onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <SheetDialog title={item.title}>
        <p className="text-[13px] text-label-2">{item.sourceTitle}{item.dismissedAt ? " · Dismissed" : ""}</p>
        <p className="my-4 max-h-[40vh] overflow-auto text-[15px] leading-6">{item.gist}</p>
        {error ? <p role="alert" className="text-red-text">{error}</p> : null}
        <SheetFooter>
          <Button variant="quiet" isDisabled={busy} onPress={onClose}>Cancel</Button>
          {item.dismissedAt ? <Button isDisabled={busy} onPress={() => void act(true)}>Restore</Button> : null}
          <Button variant="primary" isDisabled={busy} onPress={() => void act(false)}>Read now</Button>
        </SheetFooter>
      </SheetDialog>
    </Sheet>
  );
}

/** ⌘K: titles across the library and the inbox, debounced; a hit opens where it lives. */
export function SearchPalette({ open, onOpenChange, onOpenMaterial, onOpenItem }: { open: boolean; onOpenChange: (open: boolean) => void; onOpenMaterial: (id: string) => void; onOpenItem: (id: string) => void }) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const generation = useRef(0);

  useEffect(() => { if (!open) { setQuery(""); setHits([]); setError(undefined); } }, [open]);

  useEffect(() => {
    const trimmed = query.trim();
    const mine = ++generation.current;
    if (!trimmed) { setHits([]); setSearching(false); return; }
    setHits([]); setError(undefined); setSearching(true);
    const timer = window.setTimeout(() => {
      read.search(trimmed)
        .then((results) => { if (generation.current === mine) { setHits(results); setError(undefined); } })
        .catch((cause: unknown) => { if (generation.current === mine) setError(cause instanceof Error ? cause.message : "Search failed."); })
        .finally(() => { if (generation.current === mine) setSearching(false); });
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  const items: CommandPaletteItem[] = hits.map((hit) => ({ id: keyOf(hit), title: hit.title, subtitle: hit.subtitle, kind: hit.kind === "material" ? "library" : "source" }));
  const status = error ?? (searching ? "Searching…" : query.trim() ? `${hits.length} ${hits.length === 1 ? "hit" : "hits"}` : "Search your library and subscription history.");

  return (
    <CommandPalette aria-label="Search" isOpen={open} onOpenChange={onOpenChange} placeholder="Search…" query={query} onQueryChange={setQuery} items={items}
      status={status} statusIsError={error !== undefined} emptyText={searching ? "Searching…" : "Nothing matches."}
      onSelect={(key) => {
        const hit = hits.find((candidate) => keyOf(candidate) === key);
        if (!hit) return;
        onOpenChange(false);
        if (hit.kind === "material") onOpenMaterial(hit.id); else onOpenItem(hit.id);
      }} />
  );
}
