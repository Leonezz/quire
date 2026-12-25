import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { Button } from "@read/ui";
import type { Annotation, MaterialRecord, MaterialViewContent } from "../../shared/contracts";
import { read } from "./api";
import { FeedbackSheet } from "./FeedbackSheet";
import { annotationView, isPdfContent, viewOf } from "./materialViews";
import { mediaStore } from "./mediaStore";
import { rememberReadingProgress, undoReadingFinish } from "./readingProgress";
import { PdfReaderView } from "./PdfReaderView";
import type { ReaderPanel } from "./ReaderInspector";
import { ReaderNavigation, useReaderNavigation } from "./ReaderNavigation";
import { ReaderView } from "./ReaderView";
import { useMaterialView } from "./useMaterialView";
import type { MaterialQuoteJump } from "./quoteJump";
import type { ReportRequest } from "./reportRequest";

import type { SettingsSection } from "./SettingsSheet";

const FINISHED_AT = 0.95;
const MAX_CACHED_MATERIALS = 6;
const materialCaches = new WeakMap<object, Map<string, MaterialRecord>>();

function cacheForLoader(loader: object): Map<string, MaterialRecord> {
  let cache = materialCaches.get(loader);
  if (!cache) {
    cache = new Map();
    materialCaches.set(loader, cache);
  }
  return cache;
}

function readCachedMaterial(loader: object, id: string): MaterialRecord | undefined {
  const cache = cacheForLoader(loader);
  const record = cache.get(id);
  if (!record) return undefined;
  cache.delete(id);
  cache.set(id, record);
  return record;
}

function writeCachedMaterial(loader: object, record: MaterialRecord): void {
  const cache = cacheForLoader(loader);
  cache.delete(record.id);
  cache.set(record.id, record);
  while (cache.size > MAX_CACHED_MATERIALS) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function clearCachedMaterials(loader: object): void {
  materialCaches.get(loader)?.clear();
}

export interface MaterialReaderProps {
  id: string;
  /** Optional record already fetched by the caller (e.g. `readItem`), shown immediately without an "Opening…" flash. */
  initialMaterial?: MaterialRecord | undefined;
  onOpenLink: (url: string) => void;
  onOpenMaterial: (id: string, quote?: string) => void;
  /** A passage to reveal once the body is up (a citation's quote); the reader ignores one for another material. */
  jumpToQuote?: MaterialQuoteJump | undefined;
  onBack?: (() => void) | undefined;
  onOpenSettings?: ((section?: SettingsSection) => void) | undefined;
  /** The shell's Add · Search icons for the toolbar segment. */
  trailing?: ReactNode;
}

/**
 * Loads a material by id and renders the reader for its chosen view inside a pane.
 * A metadata save from the Info panel replaces the record here, so the header, body and inspector show the new values at once.
 */
export function MaterialReader(props: MaterialReaderProps) {
  return (
    <ReaderNavigation key={props.id} id={props.id} onOpenLink={props.onOpenLink}>
      <ActiveMaterialReader {...props} />
    </ReaderNavigation>
  );
}

function ActiveMaterialReader({ initialMaterial, onOpenLink, onOpenMaterial, jumpToQuote, onBack, onOpenSettings, trailing }: MaterialReaderProps) {
  const { entry, back, dismiss, updatePreview } = useReaderNavigation()!;
  const { id, link, place } = entry;
  const temporary = Boolean(link?.previewId);
  const loaderKey = read.getMaterial;
  const validInitial = link?.material ?? (initialMaterial?.id === id && Array.isArray(initialMaterial.views) ? initialMaterial : undefined);
  const initialRef = useRef<MaterialRecord | undefined>(validInitial);
  initialRef.current = validInitial;
  const [stored, setMaterial] = useState<MaterialRecord | undefined>(
    () => validInitial ?? readCachedMaterial(loaderKey, id),
  );
  const material = useMemo<MaterialRecord | undefined>(() => {
    if (!temporary) return stored?.id === id ? stored : validInitial;
    // An article with embedded audio can be read without starting a media session.
    if (!validInitial?.media) return validInitial;
    const { media: _media, ...article } = validInitial;
    return article;
  }, [id, stored, temporary, validInitial]);
  useEffect(() => { if (material) place.title = material.title; }, [material, place]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [eventError, setEventError] = useState<string | undefined>(undefined);
  useEffect(() => {
    mediaStore.setMountedReader(temporary ? undefined : id);
  }, [id, temporary]);
  useEffect(() => () => {
    mediaStore.setMountedReader(undefined);
  }, []);
  useEffect(() => {
    // Invalidate earlier entries even while the visible preview has no library record.
    if (temporary) return read.onLibraryChanged(() => clearCachedMaterials(loaderKey));
    let cancelled = false;
    const cached = readCachedMaterial(loaderKey, id);
    const fromInitial = initialRef.current?.id === id && Array.isArray(initialRef.current.views) ? initialRef.current : undefined;
    const seeded = fromInitial ?? cached;
    if (seeded) writeCachedMaterial(loaderKey, seeded);
    setMaterial(seeded); setError(undefined); setEventError(undefined);
    const load = () => read.getMaterial(id)
      .then((record) => {
        if (cancelled) return;
        if (record) {
          writeCachedMaterial(loaderKey, record);
          setMaterial(record);
        } else {
          cacheForLoader(loaderKey).delete(id);
          setError("This material is no longer in the library.");
        }
      })
      .catch((cause: unknown) => { if (!cancelled) setError(cause instanceof Error ? cause.message : "Could not load the material."); });
    if (!cached || (fromInitial && fromInitial !== cached)) void load();
    // The record is reloaded in place when the library changes (a rebuild set `rebuiltAs`, a view was fetched or made primary): no "Opening…" flash.
    const unsubscribe = read.onLibraryChanged(() => {
      clearCachedMaterials(loaderKey);
      void load();
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [id, loaderKey, temporary]);

  const handleMaterialChanged = useCallback((record: MaterialRecord) => {
    if (temporary) { updatePreview(record); return; }
    writeCachedMaterial(loaderKey, record);
    setMaterial(record);
  }, [loaderKey, temporary, updatePreview]);

  const onProgress = useCallback((fraction: number) => {
    if (temporary || !material || material.id !== id) return;
    const entry = rememberReadingProgress(id, "document", fraction, fraction >= FINISHED_AT);
    // "finished" can remove downloaded media. Only the player may send that event for an episode or video.
    if (!entry?.finished || material.media) return;
    setEventError(undefined);
    read.recordReadingEvent("finished", id).catch((cause: unknown) => {
      undoReadingFinish(id, entry);
      setEventError(cause instanceof Error ? cause.message : "Could not record that you finished reading.");
    });
  }, [id, material, temporary]);

  if (error) return <div role="alert" className="grid flex-1 place-content-center justify-items-center gap-3 p-10 text-center text-[13px] text-red-text">{error}{back ? <Button size="sm" onPress={back}>Back to article</Button> : null}</div>;
  if (!material || material.id !== id) return <div className="grid flex-1 place-items-center text-[13px] text-label-3">Opening…</div>;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <LoadedMaterialReader material={material} onMaterialChanged={handleMaterialChanged} onBack={dismiss ?? back ?? onBack} onOpenLink={onOpenLink} onOpenMaterial={onOpenMaterial} jumpToQuote={entry.key === 0 ? jumpToQuote : undefined} onProgress={onProgress} onOpenSettings={onOpenSettings} trailing={trailing} />
      {eventError ? <div role="alert" className="t-toast absolute bottom-3 left-1/2 -translate-x-1/2 rounded-pill bg-red-soft px-3.5 py-1.5 text-[12.5px] text-red-text shadow-float">{eventError}</div> : null}
    </div>
  );
}

interface LoadedProps extends Omit<MaterialReaderProps, "id"> {
  material: MaterialRecord;
  onMaterialChanged: (record: MaterialRecord) => void;
  onProgress: (fraction: number) => void;
}

/** The chosen view of a loaded material: the PDF reader or the document reader for its content, remounted per view so position and progress are the view's own. */
function LoadedMaterialReader({ material, onMaterialChanged, onBack, onOpenLink, onOpenMaterial, jumpToQuote, onProgress, onOpenSettings, trailing }: LoadedProps) {
  const views = useMaterialView(material, onMaterialChanged);
  // A citation belongs to this opening of the material, even when changing views remounts the reader.
  const { entry, back } = useReaderNavigation()!;
  const handledQuoteJump = entry.place.handledQuote;
  // A note on another view: the reader switches first, then the next reader jumps to it once its body is up.
  const [pendingJump, setPendingJump] = useState<Annotation | undefined>(undefined);
  const onJumpDone = useCallback(() => setPendingJump(undefined), []);
  const { fetchError, select } = views;
  useEffect(() => { if (fetchError) setPendingJump(undefined); }, [fetchError]);
  const jumpAcross = useCallback((annotation: Annotation) => {
    setPendingJump(annotation);
    select(annotationView(annotation, material.primaryView));
  }, [material.primaryView, select]);
  // The open panel survives a view switch (the readers own their panel state, so it is carried across the remount).
  const panelRef = useRef<ReaderPanel | null>(null);
  const onPanelChange = useCallback((panel: ReaderPanel | null) => { panelRef.current = panel; }, []);
  // "Report": one panel for both readers, about the view being read; it outlives a view switch's remount. The request is
  // kept while the panel closes (its exit animation still shows it); `nonce` starts each report from a fresh form.
  const [reporting, setReporting] = useState<{ open: boolean; request: ReportRequest; nonce: number } | undefined>(undefined);
  const onReport = useCallback((request: ReportRequest) => setReporting((current) => ({ open: true, request, nonce: (current?.nonce ?? 0) + 1 })), []);
  const closeReport = useCallback(() => setReporting((current) => (current ? { ...current, open: false } : current)), []);

  const lastReadyRef = useRef<{ id: string; content: MaterialViewContent } | undefined>(undefined);
  const { content } = views;
  if (content.status === "ready") {
    lastReadyRef.current = { id: material.id, content: content.content };
  }
  if (content.status === "error") {
    const primary = viewOf(material.views, material.primaryView);
    return (
      <div role="alert" className="grid flex-1 place-content-center gap-3 p-10 text-center text-[13px]">
        <span className="text-red-text">{content.message}</span>
        {back ? <Button size="sm" className="justify-self-center" onPress={back}>Back to article</Button> : null}
        {views.view !== material.primaryView && primary ? <Button size="sm" className="justify-self-center" onPress={() => views.select(material.primaryView)}>Read the {primary.label} view</Button> : null}
      </div>
    );
  }
  const activeContent =
    content.status === "ready"
      ? content.content
      : lastReadyRef.current?.id === material.id
        ? lastReadyRef.current.content
        : undefined;
  if (!activeContent) return <div className="grid flex-1 place-items-center text-[13px] text-label-3">Opening…</div>;
  const pdfMode = isPdfContent(activeContent);
  const Reader = pdfMode ? PdfReaderView : ReaderView;
  const failedView = fetchError ? viewOf(material.views, fetchError.view) : undefined;
  return (
    <>
      <Reader material={material} content={activeContent} views={views} onBack={onBack} onOpenLink={onOpenLink} onOpenMaterial={onOpenMaterial} onProgress={onProgress} handledQuoteJump={handledQuoteJump}
        onMaterialSaved={onMaterialChanged} onOpenSettings={onOpenSettings} onReport={onReport} trailing={trailing} pendingJump={pendingJump} onJumpDone={onJumpDone} onJumpAcross={jumpAcross} jumpToQuote={jumpToQuote} initialPanel={panelRef.current} onPanelChange={onPanelChange} />
      {reporting ? <FeedbackSheet isOpen={reporting.open} material={material} view={views.view} request={reporting.request} nonce={reporting.nonce} onClose={closeReport} /> : null}
      {fetchError ? (
        <div role="alert" className="t-toast absolute bottom-3 left-1/2 flex max-w-[min(640px,90%)] -translate-x-1/2 items-center gap-2 rounded-pill bg-red-soft py-1 pl-3.5 pr-1 text-[12.5px] text-red-text shadow-float">
          <span className="min-w-0 truncate">Could not fetch the {failedView?.label ?? fetchError.view} view — {fetchError.message}</span>
          <Button size="sm" variant="plain" className="h-6 shrink-0 px-2 text-red-text" onPress={() => views.select(fetchError.view)}>Retry</Button>
          <Button size="sm" variant="quiet" aria-label="Dismiss" className="shrink-0 text-red-text" onPress={views.dismissFetchError}><X /></Button>
        </div>
      ) : null}
    </>
  );
}
