import { useEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { documentReadingPositionKey } from "@read/reader";
import { readerStateKey } from "@read/reader-pdf";
import { Copy, Tag, Trash2 } from "lucide-react";
import { Button, ConfirmSheet, DialogTrigger, ItemList, ItemListSkeleton, ItemRow, Kbd, Popover, type Selection } from "@read/ui";
import type { MaterialSummary } from "../../shared/contracts";
import { read } from "./api";
import { ContentToolbar } from "./AppToolbar";
import { ContentColumn, ContentPane, EmptySentence, ListColumn, type ShellSlots } from "./ContentPane";
import { ErrorBoundary } from "./ErrorBoundary";
import { MaterialReader } from "./MaterialReader";
import { hostLabel } from "./ArtifactLineage";
import { InlineError } from "./ItemPreview";
import { blocksBackgroundShortcut, fileFormat, isTypingTarget, materialOriginBadge, shortDateTime } from "./format";
import { KIND_LABELS, publicationOf } from "./materialMeta";
import { forgetView, viewLabel } from "./materialViews";
import type { SettingsSection } from "./SettingsSheet";
import { forgetReadingProgress, type ReadingProgress } from "./readingProgress";
import type { Library } from "./useLibrary";
import { useLayout } from "./useLayoutMode";
import type { MaterialQuoteJump } from "./quoteJump";
import { TagPicker } from "./TagPicker";

/** Reimporting a deleted file can produce the same material ID. */
function forgetDeletedMaterials(ids: readonly string[]) {
  forgetReadingProgress(ids);
  for (const id of ids) forgetView(id);
  const deleted = new Set(ids);
  const prefixes = [documentReadingPositionKey(""), readerStateKey("")];
  try {
    for (const key of Object.keys(localStorage)) {
      const prefix = prefixes.find((candidate) => key.startsWith(candidate));
      if (!prefix) continue;
      const end = key.indexOf(":", prefix.length);
      if (end > prefix.length && deleted.has(key.slice(prefix.length, end))) localStorage.removeItem(key);
    }
  } catch {
    // Unavailable browser storage must not turn a successful deletion into an error.
  }
}

/** "Preprint · arxiv.org · Web + PDF": the bibliographic kind, then the publication when there is one, else where it came from, then the stored views when there are several. */
export function rowSource(item: MaterialSummary): string {
  const where = publicationOf(item) ?? (item.origin === "agent" ? "Agent" : item.origin === "file" ? "Local file" : hostLabel({ ...item, finalUrl: item.url }));
  const views = item.readyViews.length > 1 ? ` · ${item.readyViews.map(viewLabel).join(" + ")}` : "";
  const kind = item.origin === "file" && (item.kind === "webpage" || item.kind === "document") ? fileFormat(item.mediaType) : KIND_LABELS[item.kind];
  return `${kind} · ${where}${views}`;
}
function rowTag(item: MaterialSummary): { tag: "artifact" | "rebuilt" | "summary" } | Record<string, never> {
  if (item.origin === "agent") return { tag: "artifact" };
  if (item.rebuiltAs) return { tag: "rebuilt" };
  if (item.quality.safety === "degraded_plaintext") return { tag: "summary" };
  return {};
}
export function selectedIds(selection: Selection, materials: readonly MaterialSummary[]): string[] {
  return selection === "all" ? materials.map((item) => item.id) : materials.filter((item) => selection.has(item.id)).map((item) => item.id);
}

/** A status about one material, said in the action bar while it alone is selected (it was in the library already). */
export interface LibraryNotice { materialId: string; text: string }

export interface LibraryViewProps {
  library: Library;
  progress?: ReadonlyMap<string, ReadingProgress> | undefined;
  selected: Selection;
  onSelectionChange: (selection: Selection) => void;
  onOpenLink: (url: string) => void;
  onOpenMaterial: (id: string, quote?: string) => void;
  /** A passage to reveal in the selected material (a citation's quote); handed to its reader. */
  jumpToQuote?: MaterialQuoteJump | undefined;
  onOpenSettings: (section?: SettingsSection) => void;
  shell: ShellSlots;
  /** The scope is narrower than the whole library (a cut or a tag): an empty list says so. */
  narrowed: boolean;
  notice?: LibraryNotice | undefined;
}

/**
 * The Library (one cut, or one tag): the list on the left (multi-select with ⇧ / ⌘, ⌫ deletes
 * after asking, an action bar at the bottom while something is selected), the reader of the one
 * selected material on the right.
 */
export function LibraryView({ library, progress, selected, onSelectionChange, onOpenLink, onOpenMaterial, jumpToQuote, onOpenSettings, shell, narrowed, notice }: LibraryViewProps) {
  const { mode, showContent } = useLayout();
  const { materials, error, loading } = library;
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);
  /** A delete went through but kept the pictures: why, said under the list until something is selected again. */
  const [picturesKept, setPicturesKept] = useState<string | undefined>(undefined);
  const [bibtex, setBibtex] = useState<{ tone: "ok" | "error"; text: string } | undefined>(undefined);
  const [tagsOpen, setTagsOpen] = useState(false);
  const [tagsBusy, setTagsBusy] = useState(false);
  const [tagError, setTagError] = useState<string | undefined>(undefined);
  const ids = selectedIds(selected, materials);
  const chosen = ids.length === 1 ? materials.find((item) => item.id === ids[0]) : undefined;
  const selectedMaterialTags = useMemo(() => {
    const idSet = new Set(ids);
    return materials.filter((item) => idSet.has(item.id)).map((item) => item.tags);
  }, [ids, materials]);
  const searching = library.query.trim() !== "";
  const idsKey = ids.join(",");
  useEffect(() => {
    setBibtex(undefined);
    setTagsOpen(false);
    setTagError(undefined);
    if (idsKey !== "") setPicturesKept(undefined);
  }, [idsKey]);

  // ⌫ / Delete with a selection asks to delete it; # opens the quick-tag popover (unless typing in a field).
  useEffect(() => {
    if (ids.length === 0) return;
    const onKey = (event: KeyboardEvent) => {
      if (blocksBackgroundShortcut(event) || isTypingTarget(event.target)) return;
      if (event.key === "#" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        setTagError(undefined);
        setTagsOpen((open) => !open);
        return;
      }
      if ((event.key !== "Backspace" && event.key !== "Delete") || event.metaKey || event.ctrlKey || event.altKey) return;
      event.preventDefault();
      setDeleteError(undefined); setConfirming(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ids.length]);

  const toggleTag = async (tag: string, present: boolean) => {
    setTagsBusy(true);
    setTagError(undefined);
    try {
      await read.updateMaterialsTags(ids, present ? { add: [tag] } : { remove: [tag] });
      await library.refresh();
      return true;
    } catch (cause: unknown) {
      setTagError(cause instanceof Error ? cause.message : "Could not update tags.");
      return false;
    } finally {
      setTagsBusy(false);
    }
  };

  const copyBibtex = async () => {
    try {
      await navigator.clipboard.writeText(await read.exportBibtex(ids));
      setBibtex({ tone: "ok", text: `Copied ${ids.length} ${ids.length === 1 ? "entry" : "entries"}` });
    } catch (cause: unknown) {
      setBibtex({ tone: "error", text: cause instanceof Error ? cause.message : "Could not export BibTeX." });
    }
  };
  const remove = async () => {
    setDeleting(true); setDeleteError(undefined);
    try {
      const result = await read.deleteMaterials(ids);
      // Both readers flush their last position on unmount. Clear it afterwards.
      flushSync(() => { setConfirming(false); onSelectionChange(new Set()); });
      forgetDeletedMaterials(ids);
      setPicturesKept(result.picturesKept);
      await library.refresh();
    } catch (cause: unknown) {
      setDeleteError(cause instanceof Error ? cause.message : "Could not delete the selected materials.");
    } finally { setDeleting(false); }
  };

  // The notice gets a line of its own: beside the two buttons a narrow list column would cut it off.
  const noticeText = !bibtex && notice && chosen?.id === notice.materialId ? notice.text : undefined;
  const actionBar = ids.length > 0 ? (
    <div className="border-t border-separator text-[12.5px] text-label-2">
      {noticeText ? <p role="status" className="m-0 px-3 pt-1.5">{noticeText}</p> : null}
      <div className="flex items-center gap-1.5 px-3 py-1.5 @max-[319px]/list:gap-1 @max-[319px]/list:px-2">
        <span className={`min-w-0 truncate ${bibtex ? "" : "@max-[319px]/list:hidden"}`}>{bibtex ? <span role={bibtex.tone === "error" ? "alert" : "status"} className={bibtex.tone === "error" ? "text-red-text" : ""}>{bibtex.text}</span> : noticeText ? null : `${ids.length} selected`}</span>
        <DialogTrigger isOpen={tagsOpen} onOpenChange={(next) => { setTagsOpen(next); if (!next) setTagError(undefined); }}>
          <Button size="sm" variant="quiet" className="ml-auto shrink-0 whitespace-nowrap @max-[319px]/list:px-2" aria-label="Tag selected materials (#)">
            <Tag />
            <span>Tag</span>
          </Button>
          <Popover placement="top end" className="w-[268px] p-2.5" aria-label="Tags">
            <TagPicker materialTags={selectedMaterialTags} knownTags={library.tags} onToggle={toggleTag} busy={tagsBusy} error={tagError} />
          </Popover>
        </DialogTrigger>
        <Button size="sm" variant="quiet" className="shrink-0 whitespace-nowrap @max-[319px]/list:px-2" onPress={() => void copyBibtex()}>
          <Copy />
          <span className="@max-[319px]/list:hidden">Copy BibTeX</span>
          <span className="hidden @max-[319px]/list:inline">BibTeX</span>
        </Button>
        <Button size="sm" variant="quiet" className="shrink-0 whitespace-nowrap text-red-text @max-[319px]/list:px-2" onPress={() => { setDeleteError(undefined); setConfirming(true); }}>
          <Trash2 />Delete {ids.length} <Kbd className="@max-[319px]/list:hidden">⌫</Kbd>
        </Button>
      </div>
    </div>
  ) : picturesKept ? (
    <div className="border-t border-separator px-3 py-1.5 text-[12.5px]"><span role="alert" className="text-red-text">{picturesKept}</span></div>
  ) : undefined;
  const empty = searching ? "Nothing matches your search." : progress ? "Articles, PDFs, podcasts and videos you start will appear here." : narrowed ? "Nothing here yet." : "Nothing kept yet — press ⌘N and paste a page URL to read it here.";

  return (
    <>
      <ListColumn family="library" toolbar={shell.listToolbar} footer={actionBar}>
        {error ? <div className="p-3"><InlineError title="The library could not be loaded." message={error} /></div> : null}
        {materials.length ? (
          <ItemList aria-label="Library" items={materials} dependencies={[progress]} selectionMode="multiple" selectionBehavior="replace" selectedKeys={selected}
            onSelectionChange={(next) => {
              onSelectionChange(next);
              if (mode === "compact" && next !== "all" && next.size === 1) showContent();
            }}
            className="t-reveal flex-1">
            {(item) => {
              const badge = materialOriginBadge(item);
              const entry = progress?.get(item.id);
              const status = entry?.finished ? "Finished" : entry?.fraction === 0 ? "At start" : entry ? `${Math.max(1, Math.min(99, Math.round(entry.fraction * 100)))}% ${entry.kind === "media" ? "played" : "read"}` : "";
              return (
                <ItemRow id={item.id} title={item.title} origin={badge.label} originTone={badge.tone} source={status ? `${status} · ${rowSource(item)}` : rowSource(item)} time={shortDateTime(entry ? new Date(entry.updatedAt).toISOString() : item.fetchedAt)} minutes={item.readingMinutes} state="read" chips={item.tags}
                  {...rowTag(item)} {...(item.origin === "agent" && item.lineage?.length ? { detail: <span className="text-label-3">from {item.lineage.length} {item.lineage.length === 1 ? "material" : "materials"}</span> } : {})} />
              );
            }}
          </ItemList>
        ) : loading && !error ? (
          <ItemListSkeleton label="Loading the library" />
        ) : !error ? (
          <EmptySentence>{empty}</EmptySentence>
        ) : null}
      </ListColumn>
      <ContentColumn>
        {chosen ? (
          <ErrorBoundary key={chosen.id} label="The reader"><MaterialReader id={chosen.id} onOpenLink={onOpenLink} onOpenMaterial={onOpenMaterial} jumpToQuote={jumpToQuote} onOpenSettings={onOpenSettings} trailing={shell.trailing} /></ErrorBoundary>
        ) : (
          <ContentPane toolbar={<ContentToolbar trailing={shell.trailing} />} panel={shell.agentPanel}>
            <EmptySentence>{ids.length > 1 ? `${ids.length} materials selected — ⌫ deletes them, or select one to read it.` : "Select something to read."}</EmptySentence>
          </ContentPane>
        )}
      </ContentColumn>
      <ConfirmSheet isOpen={confirming} title={`Delete ${ids.length} ${ids.length === 1 ? "material" : "materials"}?`} message="Highlights and notes go with them. Inbox history keeps the titles."
        confirmLabel={`Delete ${ids.length}`} busyLabel="Deleting…" busy={deleting} error={deleteError} onConfirm={() => void remove()} onCancel={() => setConfirming(false)} />
    </>
  );
}
