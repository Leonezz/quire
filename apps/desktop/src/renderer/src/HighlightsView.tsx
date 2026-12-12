import { useEffect, useMemo, useState } from "react";
import { BookOpen } from "lucide-react";
import { Button, ItemList, ItemListSkeleton, ItemRow, TextField, formatMediaClock } from "@read/ui";
import type { Annotation, AnnotationPage, AnnotationQuery, MaterialSummary } from "../../shared/contracts";
import { read } from "./api";
import { annotationKey as rowId, retryNoteSave, useNoteEdits, waitForNoteWrites } from "./annotations";
import { ContentToolbar } from "./AppToolbar";
import { ContentColumn, ContentPane, EmptySentence, ListColumn, type ShellSlots } from "./ContentPane";
import { relativeTime } from "./format";
import { rememberView, viewLabel } from "./materialViews";
import { useLayout } from "./useLayoutMode";

type Cursor = NonNullable<AnnotationQuery["before"]>;

interface HighlightsViewProps {
  materials: readonly MaterialSummary[];
  shell: ShellSlots;
  onOpenMaterial: (id: string, quote?: string) => void;
  onCountChange?: (count: number) => void;
}

/** One page per request. The compiled title matches avoid reading every material again in the engine. */
export function HighlightsView({ materials, shell, onOpenMaterial, onCountChange }: HighlightsViewProps) {
  const { mode, showContent } = useLayout();
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<Cursor[]>([]);
  const [page, setPage] = useState<AnnotationPage>();
  const [selected, setSelected] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [retrying, setRetrying] = useState<Annotation>();
  const edits = useNoteEdits();
  const query = input.trim().toLowerCase();
  const before = history.at(-1);
  const byId = useMemo(() => new Map(materials.map((m) => [m.id, m])), [materials]);
  const unsaved = retrying ?? Array.from(edits.values()).find((edit) => !edit.saving && byId.has(edit.annotation.materialId))?.annotation;
  const titleMatches = useMemo(() => query ? materials.filter((m) => m.title.toLowerCase().includes(query)).map((m) => m.id) : undefined, [materials, query]);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    setPage(undefined);
    const timer = window.setTimeout(async () => {
      try {
        await waitForNoteWrites();
        if (cancelled) return;
        const result = await read.queryAnnotations({ ...(query ? { query, titleMatches } : {}), ...(before ? { before } : {}) });
        if (cancelled) return;
        setPage(result);
        if (!query) onCountChange?.(result.total);
      } catch {
        if (!cancelled) setFailed(true);
      }
    }, query && !before ? 160 : 0);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [query, titleMatches, before, retry, onCountChange]);

  const notes = useMemo(() => page?.annotations.map((a) => edits.get(rowId(a))?.annotation ?? a) ?? [], [page, edits]);
  const current = notes.find((a) => rowId(a) === selected) ?? notes[0];
  const source = current && byId.get(current.materialId);
  const last = page?.annotations.at(-1);
  const retrySave = async (draft: Annotation) => {
    const saving = retryNoteSave(draft);
    if (!saving) return;
    setRetrying(draft);
    const saved = await saving;
    setRetrying(undefined);
    if (saved) {
      // Saving changes both the sort order and which notes match the current search.
      setHistory([]);
      setRetry((value) => value + 1);
    }
  };
  const open = (a: Annotation) => {
    if (a.view) rememberView(a.materialId, a.view);
    onOpenMaterial(a.materialId, a.quote || undefined);
  };
  const select = (id: string) => {
    setSelected(id);
    if (mode === "compact") showContent();
  };
  const footer = before || page?.hasMore ? (
    <div className="flex justify-between border-t border-separator px-3 py-1.5">
      <Button variant="quiet" size="sm" isDisabled={!before} onPress={() => setHistory(history.slice(0, -1))}>Newer</Button>
      <Button variant="quiet" size="sm" isDisabled={!page?.hasMore || !last}
        onPress={() => { if (last) setHistory([...history, [last.updatedAt, last.materialId, last.id]]); }}>Older</Button>
    </div>
  ) : undefined;

  return (
    <>
      <ListColumn family="library" toolbar={shell.listToolbar} footer={footer}>
        <TextField aria-label="Search highlights" type="search" maxLength={256} placeholder="Search quotes, notes, titles…" className="mx-3 mt-3 mb-1"
          value={input} onChange={(value) => { setInput(value); setHistory([]); setSelected(undefined); }} />
        {unsaved ? (
          <div role={retrying ? "status" : "alert"} className="mx-3 mt-2 text-[12px] [overflow-wrap:anywhere]">
            <p className={retrying ? "text-label-2" : "text-red-text"}>
              {retrying ? "Saving note" : "Unsaved note"} on {byId.get(unsaved.materialId)?.title}. {!retrying && "Retry before quitting Quire."}
            </p>
            <p className="mt-1 line-clamp-2 select-text text-label-2">{unsaved.note || "Remove note text"}</p>
            <div className="mt-1 flex flex-wrap gap-1">
              <Button size="sm" isDisabled={!!retrying} onPress={() => void retrySave(unsaved)}>{retrying ? "Saving…" : "Retry save"}</Button>
              <Button size="sm" variant="plain" onPress={() => open(unsaved)}>Open in reader</Button>
            </div>
          </div>
        ) : null}
        {page?.skippedFiles ? (
          <p role="status" className="mx-3 mt-2 text-[12px] text-label-2">Couldn’t read highlights from {page.skippedFiles} {page.skippedFiles === 1 ? "material" : "materials"}.</p>
        ) : null}
        {failed ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 p-3 text-[13px] text-label-2">
            Couldn’t load highlights.<Button size="sm" onPress={() => setRetry(retry + 1)}>Try again</Button>
          </div>
        ) : !page ? <ItemListSkeleton label="Loading highlights" /> : current ? (
          <ItemList aria-label="Highlights" items={notes} dependencies={[byId]} selectionMode="single" selectionBehavior="replace" disallowEmptySelection
            selectedKeys={new Set([rowId(current)])} onSelectionChange={(keys) => {
              const key = keys === "all" ? undefined : [...keys][0];
              if (key !== undefined) select(String(key));
            }} onAction={(key) => select(String(key))} className="flex-1">
            {(a) => <ItemRow id={rowId(a)} title={a.quote.trim().slice(0, 180) || "Page selection"} state="read" time={relativeTime(a.updatedAt)}
              source={byId.get(a.materialId)?.title ?? "Unavailable material"} gist={a.note?.slice(0, 240)} />}
          </ItemList>
        ) : (
          <EmptySentence>{query ? "No matching highlights." : "Select a passage while reading to highlight it or add a note."}</EmptySentence>
        )}
      </ListColumn>
      <ContentColumn>
        <ContentPane toolbar={<ContentToolbar trailing={shell.trailing} />} panel={shell.agentPanel}>
          {current ? (
            <article key={rowId(current)} aria-label="Selected highlight" className="list-scroll min-h-0 flex-1 overflow-y-auto px-6 py-8 @min-[580px]/content:px-12">
              <div className="mx-auto max-w-[640px] [overflow-wrap:anywhere]">
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-label-2">
                  <i aria-hidden="true" className="size-2.5 rounded-full" style={{ backgroundColor: current.color }} />
                  <time dateTime={current.updatedAt}>{new Date(current.updatedAt).toLocaleDateString()}</time>
                  {current.view ? <span>{viewLabel(current.view)}</span> : null}
                  {current.timeRange ? <span className="font-mono">{formatMediaClock(current.timeRange[0])}</span> : null}
                </div>
                <h2 className="mt-2 mb-3 text-[17px] leading-6 font-semibold text-label">{source?.title ?? "Unavailable material"}</h2>
                {source ? <Button size="sm" variant="default" onPress={() => open(current)}><BookOpen />Open in reader</Button> : null}
                {current.quote ? (
                  <blockquote style={{ borderColor: current.color }} className="mx-0 my-7 select-text border-l-[3px] pl-5 text-[18px] leading-[1.65] whitespace-pre-wrap text-label">{current.quote}</blockquote>
                ) : null}
                {current.note ? (
                  <section className="mt-6 border-t border-separator pt-5">
                    <h3 className="mt-0 mb-2 text-[12px] font-semibold text-label-2">Your note</h3>
                    <p className="m-0 select-text text-[15px] leading-[1.65] whitespace-pre-wrap text-label">{current.note}</p>
                  </section>
                ) : null}
              </div>
            </article>
          ) : <EmptySentence>{page && !page.total ? "Your highlights and notes appear here." : "Select a highlight to review it."}</EmptySentence>}
        </ContentPane>
      </ContentColumn>
    </>
  );
}
