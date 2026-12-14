import { useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button, Checkbox, Icon } from "@read/ui";
import type { TagCount } from "../../shared/contracts";

const MAX_TAG_LENGTH = 40;

export interface TagPickerProps {
  /** Tag lists of each target material (one entry for single-item reader, many for multi-select Library). */
  materialTags: readonly (readonly string[])[];
  /** Known library tags with usage counts. */
  knownTags: readonly TagCount[];
  /** Toggle `tag` on (`present = true`) or off (`present = false`) across all target materials. Return `false` if failed. */
  onToggle: (tag: string, present: boolean) => Promise<boolean | void> | boolean | void;
  busy?: boolean | undefined;
  error?: string | undefined;
}

type TagState = "all" | "some" | "none";

interface PickerEntry {
  tag: string;
  count: number;
  state: TagState;
}

function normalizeTagDraft(raw: string): string {
  return raw.trim().slice(0, MAX_TAG_LENGTH).trim();
}

/**
 * Popover body for quick tagging: filter existing tags, toggle them (with indeterminate state when
 * a multi-selection partially shares a tag), or press Enter / click Create to add a new tag.
 */
export function TagPicker({ materialTags, knownTags, onToggle, busy = false, error }: TagPickerProps) {
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const entries = useMemo<PickerEntry[]>(() => {
    const byKey = new Map<string, { tag: string; count: number }>();
    for (const entry of knownTags) {
      const key = entry.tag.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, { tag: entry.tag, count: entry.count });
    }
    for (const list of materialTags) {
      for (const raw of list) {
        const key = raw.toLowerCase();
        if (!byKey.has(key)) byKey.set(key, { tag: raw, count: 1 });
      }
    }
    const targetSets = materialTags.map((list) => new Set(list.map((t) => t.toLowerCase())));
    const list: PickerEntry[] = [];
    for (const [key, entry] of byKey) {
      let hits = 0;
      for (const set of targetSets) {
        if (set.has(key)) hits += 1;
      }
      const state: TagState = targetSets.length > 0 && hits === targetSets.length ? "all" : hits > 0 ? "some" : "none";
      list.push({ tag: entry.tag, count: entry.count, state });
    }
    list.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, undefined, { sensitivity: "base" }));
    return list;
  }, [knownTags, materialTags]);

  const trimmed = normalizeTagDraft(draft);
  const query = trimmed.toLowerCase();
  const visible = useMemo(
    () => (query ? entries.filter((entry) => entry.tag.toLowerCase().includes(query)) : entries),
    [entries, query],
  );
  const exactMatch = query ? entries.find((entry) => entry.tag.toLowerCase() === query) : undefined;
  const canCreate = trimmed.length > 0 && !exactMatch;

  const commit = async (tag: string, present: boolean, clearDraft = false) => {
    try {
      const result = await onToggle(tag, present);
      if (clearDraft && result !== false) setDraft("");
    } catch {
      // Caller surfaces the error; keep draft intact so the user can retry.
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && draft) {
      event.stopPropagation();
      setDraft("");
      return;
    }
    if (event.key === "Enter" && trimmed) {
      event.preventDefault();
      if (exactMatch) {
        void commit(exactMatch.tag, exactMatch.state !== "all", true);
      } else {
        void commit(trimmed, true, true);
      }
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <input
        ref={inputRef}
        type="text"
        autoFocus
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        disabled={busy}
        placeholder="Filter or create tag…"
        aria-label="Filter or create tag"
        className="h-8 w-full rounded-control bg-fill px-2.5 text-[13px] text-label outline-none placeholder:text-label-3 focus:bg-content focus:shadow-[0_0_0_1px_var(--separator),0_0_0_4px_var(--accent-soft)] disabled:opacity-45"
      />
      {canCreate ? (
        <Button
          size="sm"
          variant="plain"
          isDisabled={busy}
          className="w-full justify-start px-2"
          onPress={() => {
            void commit(trimmed, true, true);
            inputRef.current?.focus();
          }}
        >
          <Icon of={Plus} size="sm" />
          <span className="truncate">Create &ldquo;{trimmed}&rdquo;</span>
        </Button>
      ) : null}
      {visible.length ? (
        <div className="list-scroll flex max-h-[220px] flex-col gap-0.5 overflow-y-auto py-0.5">
          {visible.map((entry) => (
            <div key={entry.tag} className="flex items-center gap-2 rounded-control px-1.5 py-1 hover:bg-fill">
              <Checkbox
                isSelected={entry.state === "all"}
                isIndeterminate={entry.state === "some"}
                isDisabled={busy}
                className="min-w-0 flex-1 items-center text-[13px]"
                onChange={() => void commit(entry.tag, entry.state !== "all")}
              >
                <span className="block truncate">{entry.tag}</span>
              </Checkbox>
              <span className="shrink-0 text-[11.5px] tabular-nums text-label-3">{entry.count}</span>
            </div>
          ))}
        </div>
      ) : !canCreate ? (
        <p className="m-0 px-1.5 py-2 text-[12.5px] text-label-3">
          {entries.length ? "No matching tags." : "Type a tag name and press Enter."}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="m-0 rounded-control bg-red-soft px-2.5 py-1.5 text-[12px] text-red-text">
          {error}
        </p>
      ) : null}
    </div>
  );
}
