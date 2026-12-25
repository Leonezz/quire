import { createContext, Fragment, useCallback, useContext, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import { safeExternalUrl, type StoredDocumentReadingPosition } from "@read/reader";
import type { PdfReaderState } from "@read/reader-pdf";
import { Button } from "@read/ui";
import type { MaterialRecord, MaterialViewId, ReaderLink } from "../../shared/contracts";
import { read } from "./api";
import { blocksBackgroundShortcut, isTypingTarget } from "./format";
import { isReportShortcut } from "./keyboardMap";
import { linkedPdfPage } from "./materialViews";

/** Positions belong to an opening, not a URL. A → B → A can have two different places in A. */
interface Place {
  title?: string;
  view?: MaterialViewId;
  documents: Map<string, StoredDocumentReadingPosition>;
  pdf: { current: PdfReaderState | undefined };
  page?: number;
  handledQuote: { current: number | undefined };
}

interface Entry {
  key: number;
  id: string;
  link?: ReaderLink;
  place: Place;
}

interface Navigation {
  entry: Entry;
  back: (() => void) | undefined;
  forward: (() => void) | undefined;
  previousTitle: string | undefined;
  nextTitle: string | undefined;
  open: (url: string) => void;
  dismiss: (() => void) | undefined;
  updatePreview: (material: MaterialRecord) => void;
  save: ((retry?: () => void) => Promise<MaterialRecord | undefined>) | undefined;
  reportSaveError: (message: string, retry: () => void) => void;
  saving: boolean;
}

type Notice = { kind: "loading"; url: string } | { kind: "error"; url: string; message: string } | { kind: "save"; message: string; retry: () => void };
const Context = createContext<Navigation | undefined>(undefined);
export const useReaderNavigation = () => useContext(Context);

/** A preview has no stored record to tag, inspect, report or give to the agent. */
export function isLibraryAction(event: KeyboardEvent): boolean {
  if (isReportShortcut(event)) return true;
  if (event.metaKey || event.ctrlKey) return event.key === "j" && !event.shiftKey;
  return !event.altKey && ["#", "i", "n"].includes(event.key) && !isTypingTarget(event.target);
}

function newPlace(): Place {
  return { documents: new Map(), pdf: { current: undefined }, handledQuote: { current: undefined } };
}

const MAX_ENTRIES = 16;
const discard = (token: string) => { void read.discardPreview(token).catch(() => undefined); };

/** Scoped to one selected row. The shell, including its filters, stays on the source. */
export function ReaderNavigation({ id, onOpenLink, children }: { id: string; onOpenLink: (url: string) => void; children: ReactNode }) {
  const [history, setHistory] = useState<{ entries: Entry[]; index: number }>(() => ({
    entries: [{ id, key: 0, place: newPlace() }], index: 0,
  }));
  const { entries, index } = history;
  const entry = entries[index]!;
  const token = entry.link?.previewId;
  const [notice, setNotice] = useState<Notice>();
  const [saving, setSaving] = useState(false);
  const pendingSave = useRef<Promise<MaterialRecord | undefined> | undefined>(undefined);
  const generation = useRef(0);
  const owned = useRef(new Set<string>());
  useEffect(() => {
    const live = new Set(entries.map((item) => item.link?.previewId));
    for (const key of owned.current) {
      if (!live.has(key)) { owned.current.delete(key); discard(key); }
    }
  }, [entries]);
  useEffect(() => () => {
    generation.current++;
    for (const key of owned.current) discard(key);
    owned.current.clear();
  }, []);

  const dismiss = useCallback(() => {
    generation.current++;
    setNotice(undefined);
  }, []);
  const move = useCallback((delta: number) => {
    if (pendingSave.current) return;
    dismiss();
    setHistory((state) => ({ ...state, index: Math.max(0, Math.min(state.index + delta, state.entries.length - 1)) }));
  }, [dismiss]);
  const back = useCallback(() => move(-1), [move]);
  const forward = useCallback(() => move(1), [move]);
  const canBack = index > 0;
  const canForward = index + 1 < entries.length;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (blocksBackgroundShortcut(event) || isTypingTarget(event.target) || event.shiftKey || event.altKey) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key === "[" && (canBack || notice)) { event.preventDefault(); if (notice) dismiss(); else back(); }
      if (event.key === "]" && canForward) { event.preventDefault(); forward(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [back, canBack, canForward, dismiss, forward, notice]);

  const open = useCallback((url: string) => {
    if (pendingSave.current) return;
    const key = ++generation.current;
    setNotice({ kind: "loading", url });
    void read.previewUrl(url).then((link) => {
      if (key !== generation.current || link.material.id === entry.id) {
        if (link.previewId) discard(link.previewId);
        if (key === generation.current) setNotice(undefined);
        return;
      }
      if (link.previewId) owned.current.add(link.previewId);
      const place = newPlace();
      const target = new URL(url);
      const page = linkedPdfPage(url);
      if (page) place.page = page;
      const pdf = link.material.views.find((v) => v.id === "pdf");
      if (pdf && (place.page || /\.pdf$/i.test(target.pathname) || pdf.url === url.split("#")[0])) place.view = "pdf";
      place.title = link.material.title;
      const next: Entry = { key, id: link.material.id, link, place };
      setHistory((state) => {
        const kept = state.entries.slice(0, state.index + 1);
        if (kept.length >= MAX_ENTRIES) kept.splice(1, 1); // Always keep the source.
        return { index: kept.length, entries: [...kept, next] };
      });
      setNotice(undefined);
    }).catch((cause: unknown) => {
      if (key !== generation.current) return;
      setNotice({ kind: "error", url, message: cause instanceof Error ? cause.message : "Could not read this link." });
    });
  }, [entry.id]);

  const updatePreview = useCallback((material: MaterialRecord) => {
    if (!token) return;
    setHistory((state) => ({
      ...state, entries: state.entries.map((item) => item.link?.previewId === token ? { ...item, link: { material, previewId: token } } : item),
    }));
  }, [token]);

  const reportSaveError = useCallback((message: string, retry: () => void) => {
    setNotice({ kind: "save", message, retry });
  }, []);
  const save = useCallback(function promote(retry?: () => void) {
    if (!token) return Promise.resolve(undefined);
    if (pendingSave.current) return pendingSave.current;
    dismiss();
    setSaving(true);
    pendingSave.current = read.savePreview(token, entry.id).then((material) => {
      setHistory((state) => ({
        ...state, entries: state.entries.map((item) => item.link?.previewId === token ? { ...item, id: material.id, link: { material } } : item),
      }));
      return material;
    }).catch((cause: unknown) => {
      reportSaveError(cause instanceof Error ? cause.message : "Could not save this article.", retry ?? (() => void promote()));
      return undefined;
    }).finally(() => { pendingSave.current = undefined; setSaving(false); });
    return pendingSave.current;
  }, [dismiss, entry.id, reportSaveError, token]);

  // PDF.js owns internal destinations. Only handle external annotations and the
  // explicit browser gesture on article links, leaving headers and footnotes alone.
  const onClickCapture = (event: MouseEvent) => {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    const anchor = event.target.closest<HTMLAnchorElement>("a[href]");
    if (!anchor) return;
    const browser = event.metaKey || event.ctrlKey;
    if (!(browser && anchor.hasAttribute("data-reader-link")) && !anchor.closest(".annotationLayer")) return;
    const url = safeExternalUrl(anchor.getAttribute("href") ?? undefined);
    if (!url || !/^https?:/i.test(url) || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (browser) onOpenLink(url);
    else open(url);
  };

  return (
    <Context.Provider value={{
      entry, open, updatePreview, saving, save: token ? save : undefined, reportSaveError, dismiss: notice ? dismiss : undefined,
      back: canBack ? back : undefined, forward: canForward ? forward : undefined,
      previousTitle: entries[index - 1]?.place.title, nextTitle: entries[index + 1]?.place.title,
    }}>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col" onClickCapture={onClickCapture}>
        <Fragment key={entry.key}>{children}</Fragment>
        {notice ? (
          <div role={notice.kind === "loading" ? "status" : "alert"} className="glass-strong t-toast absolute bottom-4 left-1/2 z-30 flex w-max max-w-[94%] -translate-x-1/2 items-center gap-2 rounded-card py-1 pl-3.5 pr-1 text-[12.5px] text-label shadow-float">
            {notice.kind === "loading" ? <span className="truncate">Opening {new URL(notice.url).hostname}…</span> : (
              <>
                <span className="line-clamp-2 min-w-0" title={notice.message}>{notice.message}</span>
                <Button size="sm" variant="plain" className="shrink-0" onPress={() => {
                  if (notice.kind === "save") { dismiss(); notice.retry(); }
                  else open(notice.url);
                }}>Retry</Button>
                {notice.kind === "error" ? <Button size="sm" variant="plain" className="shrink-0" onPress={() => { onOpenLink(notice.url); dismiss(); }}>Open in browser</Button> : null}
              </>
            )}
            <Button size="sm" variant="quiet" aria-label={notice.kind === "loading" ? "Cancel opening link" : "Dismiss"} className="shrink-0" onPress={dismiss}><X /></Button>
          </div>
        ) : null}
      </div>
    </Context.Provider>
  );
}
