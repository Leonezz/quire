import { useMemo, type ReactNode } from "react";
import { Bookmark } from "lucide-react";
import { Button, ItemList, ItemRow, ItemSection } from "@read/ui";
import type { ItemRecord } from "../../shared/contracts";
import { ContentToolbar } from "./AppToolbar";
import { ContentColumn, ContentPane, EmptySentence, ListColumn, type ShellSlots } from "./ContentPane";
import { ErrorBoundary } from "./ErrorBoundary";
import { MaterialReader } from "./MaterialReader";
import { InlineError, ItemPreview, KeptNoticeLine } from "./ItemPreview";
import { dayLabel, itemOriginBadge, signalsOf, timeOf } from "./format";
import { useItemReader } from "./useItemReader";
import { useLayout } from "./useLayoutMode";

interface Group { id: string; title: string; items: ItemRecord[] }

/** Newest first, by day; groups appear in the order their first item does. */
function groupByDay(items: ItemRecord[]): Group[] {
  const groups = new Map<string, Group>();
  for (const item of items) {
    const title = dayLabel(item.publishedAt);
    const group = groups.get(title) ?? { id: `day:${title}`, title, items: [] };
    group.items.push(item);
    groups.set(title, group);
  }
  return [...groups.values()];
}

/** Letter keys are reserved for decisions here, so the list turns typeahead off: it would take them first and jump to a row. */
const shortcuts = { q: "queue", e: "dismiss" } as const;

const queuedShortcuts = { q: "unqueue", e: "dismiss" } as const;

export interface ItemViewProps {
  items: ItemRecord[];
  selectedId: string | undefined;
  onSelect: (id: string | undefined) => void;
  refresh: () => Promise<void>;
  onOpenLink: (url: string) => void;
  onOpenMaterial: (id: string) => void;
  shell: ShellSlots;
  /** The lists could not be loaded: said at the top of the list, never swallowed. */
  error?: string | undefined;
}

/** The Inbox (or one source's history): day groups on the left, the preview or the reader on the right. */
export function InboxView({ items, selectedId, onSelect, refresh, onOpenLink, onOpenMaterial, shell, error, empty, welcome, sourceView = false }: ItemViewProps & { empty: string; welcome?: ReactNode; sourceView?: boolean }) {
  const { mode, showContent } = useLayout();
  const groups = useMemo(() => groupByDay(items), [items]);
  const orderedIds = useMemo(() => groups.flatMap((group) => group.items.map((item) => item.id)), [groups]);
  const current = items.find((item) => item.id === selectedId);
  const autoReading = useMemo(
    () => (sourceView && current?.materialId && current.openedAt
      ? { itemId: current.id, materialId: current.materialId }
      : undefined),
    [sourceView, current?.id, current?.materialId, current?.openedAt],
  );
  const { reading, failure, decisionError, busy, kept, dismissed, undoDismiss, listRef, select, readNow, keep, decide, closeReader } = useItemReader({ orderedIds, selectedId, onSelect, refresh, leavesOnRead: !sourceView, leavesOnKeep: !sourceView, shortcuts: current?.queuedAt ? queuedShortcuts : shortcuts, autoReading });
  const readingLeftList = Boolean(reading && !items.some((item) => item.id === reading.itemId));
  const displayedSelection = readingLeftList ? undefined : selectedId;
  const keptLine = kept ? <KeptNoticeLine title={kept.title} onOpen={() => onOpenMaterial(kept.materialId)} /> : undefined;

  return (
    <>
      <ListColumn family="items" toolbar={shell.listToolbar} listRef={listRef} footer={dismissed ? (
        <div role="status" className="flex items-center gap-2 border-t border-separator px-3 py-2 text-[13px]">
          <span className="min-w-0 flex-1 truncate">{dismissed.error ?? `Dismissed · ${dismissed.title}`}</span>
          <Button size="sm" variant="plain" isDisabled={!!busy} onPress={() => void undoDismiss()}>Undo</Button>
        </div>
      ) : null}>
        {error ? <div className="p-3"><InlineError title="Some items could not be loaded." message={error} /></div> : null}
        {items.length ? (
          <ItemList aria-label={sourceView ? "Source articles" : "Inbox"} items={groups} disallowTypeAhead selectionMode="single" selectionBehavior="replace" disallowEmptySelection={!readingLeftList} selectedKeys={displayedSelection ? new Set([displayedSelection]) : new Set()}
            onSelectionChange={(keys) => { const key = keys === "all" ? undefined : [...keys][0]; if (key !== undefined && (readingLeftList || String(key) !== selectedId)) { select(String(key)); if (mode === "compact") showContent(); } }}
            onAction={(key) => { if (mode === "compact") showContent(); void readNow(String(key)); }} className="list-enter flex-1">
            {(group) => (
              <ItemSection id={group.id} title={group.title} items={group.items}>
                {(item) => {
                  const badge = itemOriginBadge(item);
                  return (
                    <ItemRow id={item.id} title={item.title} origin={badge.label} originTone={badge.tone} source={item.sourceTitle} time={timeOf(item.publishedAt)} gist={item.gist} minutes={item.readingMinutes} signals={signalsOf(item.signals)} state={item.queuedAt ? "queued" : item.openedAt ? "read" : "unread"} kept={Boolean(item.keptAt)}
                      {...(item.introducedBy ? { tag: "agent" as const } : item.summaryOnly ? { tag: "summary" as const } : {})} />
                  );
                }}
              </ItemSection>
            )}
          </ItemList>
        ) : welcome && mode === "compact" ? welcome : (
          <EmptySentence>{empty}</EmptySentence>
        )}
      </ListColumn>
      <ContentColumn>
        {reading ? (
          <ErrorBoundary key={reading.materialId} label="The reader" onReset={closeReader}><MaterialReader id={reading.materialId} initialMaterial={reading.material} onOpenLink={onOpenLink} onOpenMaterial={onOpenMaterial} onBack={closeReader} trailing={shell.trailing} /></ErrorBoundary>
        ) : (
          <ContentPane toolbar={<ContentToolbar trailing={shell.trailing} />} panel={shell.agentPanel}>
            {current ? (
              <ItemPreview item={current} busy={busy !== undefined} failure={failure?.itemId === current.id ? failure : undefined} error={decisionError?.itemId === current.id ? decisionError.message : undefined} kept={keptLine} onOpenLink={onOpenLink}
                actions={[
                  { label: busy === "read" ? "Opening…" : autoReading ? "Continue" : "Read now", kbd: "↵", onPress: () => void readNow(current.id) },
                  { label: busy === "keep" ? "Saving…" : "Save to Library", kbd: "k", icon: <Bookmark />, onPress: () => void keep(current.id) },
                  { label: current.queuedAt ? "Remove from Read Later" : "Read Later", kbd: "q", onPress: () => void decide(current.id, current.queuedAt ? "unqueue" : "queue") },
                  { label: "Dismiss", kbd: "e", variant: "quiet", onPress: () => void decide(current.id, "dismiss") },
                ]} />
            ) : (
              <>
                {keptLine}
                {welcome ?? <EmptySentence>Select something to read.</EmptySentence>}
              </>
            )}
          </ContentPane>
        )}
      </ContentColumn>
    </>
  );
}
