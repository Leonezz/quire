import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MaterialRecord, MaterialView, MaterialViewContent, MaterialViewId } from "../../shared/contracts";
import { read } from "./api";
import { contentOfRecord, initialViewOf, rememberView, viewOf } from "./materialViews";
import { useReaderNavigation } from "./ReaderNavigation";

export type ViewContentState = { status: "loading" } | { status: "ready"; content: MaterialViewContent } | { status: "error"; message: string };
export interface ViewFetchError { view: MaterialViewId; message: string }

/** What the reader, its toolbar and the Info panel need to switch between a material's views. */
export interface MaterialViewController {
  /** The view being read. */
  view: MaterialViewId;
  views: readonly MaterialView[];
  primaryView: MaterialViewId;
  /** The chosen view's content: the record's own for the primary, loaded through getMaterialView otherwise. */
  content: ViewContentState;
  /** The view fetchMaterialView is storing right now (an `available` or `failed` one that was chosen), if any. */
  fetching: MaterialViewId | undefined;
  /** Why the last fetch did not go through; the view stayed where it was. Cleared by the next attempt or switch. */
  fetchError: ViewFetchError | undefined;
  /** Reads `view`: at once when it is ready, after fetching it when it is not. */
  select: (view: MaterialViewId) => void;
  /** Fetches and stores a view without switching to it (the Info panel's Fetch / Retry). Failures land in `fetchError`. */
  fetch: (view: MaterialViewId) => Promise<void>;
  /** Makes a ready view the one the reader opens first; throws with the engine's message when it cannot. */
  makePrimary: (view: MaterialViewId) => Promise<void>;
  dismissFetchError: () => void;
}

const messageOf = (cause: unknown, fallback: string) => (cause instanceof Error ? cause.message : fallback);

/**
 * The chosen view of a material (remembered per material in localStorage) and its content. A view that is
 * not stored yet is fetched first; the record handed back by the engine goes to `onMaterialChanged` so
 * the statuses (and, after "make primary", the record's own content) update without waiting for library:changed.
 */
export function useMaterialView(material: MaterialRecord, onMaterialChanged?: ((record: MaterialRecord) => void) | undefined): MaterialViewController {
  const entry = useReaderNavigation()?.entry;
  const previewId = entry?.link?.previewId;
  const place = entry?.place;
  // Restore once on entry. While reading, an updated record may acquire a new
  // primary view (for example, a newly available transcript).
  const [chosen, setChosen] = useState<{ id: string; view: MaterialViewId } | undefined>(() =>
    place?.view && viewOf(material.views, place.view)?.status === "ready" ? { id: material.id, view: place.view } : undefined,
  );
  const view = chosen?.id === material.id ? chosen.view : previewId ? material.primaryView : initialViewOf(material);
  const [fetching, setFetching] = useState<MaterialViewId | undefined>(undefined);
  const [fetchError, setFetchError] = useState<ViewFetchError | undefined>(undefined);
  const cacheRef = useRef<Map<string, ViewContentState>>(new Map());
  const [, bumpCache] = useState(0);

  const versionStamp = useMemo(
    () =>
      `${material.id}:${material.fetchedAt}:${material.views
        .map((v) => `${v.id}:${v.status}:${v.byteLength ?? 0}:${v.fetchedAt ?? ""}`)
        .join(",")}`,
    [material.fetchedAt, material.id, material.views],
  );
  const primaryContent = useMemo(() => contentOfRecord(material), [material]);
  const isPrimary = view === material.primaryView;
  const remoteKey = `${versionStamp}:${view}`;
  const label = viewOf(material.views, view)?.label ?? view;
  const cachedEntry = cacheRef.current.get(remoteKey);

  useEffect(() => {
    if (isPrimary) return;
    const existing = cacheRef.current.get(remoteKey);
    if (existing?.status === "ready") return;
    let cancelled = false;
    cacheRef.current.set(remoteKey, { status: "loading" });
    bumpCache((n) => n + 1);
    const request = previewId ? read.getMaterialView(material.id, view, previewId) : read.getMaterialView(material.id, view);
    request
      .then((loaded) => {
        if (cancelled) return;
        cacheRef.current.set(
          remoteKey,
          loaded
            ? { status: "ready", content: loaded }
            : { status: "error", message: `The ${label} view is not stored for this material.` },
        );
        bumpCache((n) => n + 1);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        cacheRef.current.set(remoteKey, {
          status: "error",
          message: messageOf(cause, "Could not load this view."),
        });
        bumpCache((n) => n + 1);
      });
    return () => { cancelled = true; };
  }, [isPrimary, label, material.id, previewId, remoteKey, view]);

  // Warm ready companion text views (`shownotes` / `transcript`) in the background so switching tabs is synchronous (0ms).
  useEffect(() => {
    if (previewId) return;
    let cancelled = false;
    for (const candidate of material.views) {
      if (
        candidate.id === material.primaryView ||
        candidate.id === view ||
        candidate.status !== "ready" ||
        (candidate.id !== "shownotes" && candidate.id !== "transcript")
      ) {
        continue;
      }
      const key = `${versionStamp}:${candidate.id}`;
      if (cacheRef.current.has(key)) continue;
      cacheRef.current.set(key, { status: "loading" });
      read.getMaterialView(material.id, candidate.id)
        .then((loaded) => {
          if (cancelled) return;
          if (loaded) {
            cacheRef.current.set(key, { status: "ready", content: loaded });
            bumpCache((n) => n + 1);
          } else {
            cacheRef.current.delete(key);
          }
        })
        .catch(() => {
          if (!cancelled) cacheRef.current.delete(key);
        });
    }
    return () => { cancelled = true; };
  }, [material.id, material.primaryView, material.views, previewId, versionStamp, view]);

  const content: ViewContentState = isPrimary
    ? { status: "ready", content: primaryContent }
    : cachedEntry ?? { status: "loading" };

  const switchTo = useCallback((target: MaterialViewId) => {
    if (place) place.view = target;
    if (!previewId) rememberView(material.id, target);
    setChosen({ id: material.id, view: target });
    setFetchError(undefined);
  }, [material.id, place, previewId]);

  /** Runs fetchMaterialView for `target`; true when the engine stored it. */
  const fetchView = useCallback(async (target: MaterialViewId): Promise<boolean> => {
    if (!viewOf(material.views, target)) { setFetchError({ view: target, message: "This material has no such view." }); return false; }
    setFetching(target); setFetchError(undefined);
    try {
      const result = await (previewId ? read.fetchMaterialView(material.id, target, previewId) : read.fetchMaterialView(material.id, target));
      if (!result.ok) { setFetchError({ view: target, message: result.message }); return false; }
      onMaterialChanged?.(result.material);
      return true;
    } catch (cause: unknown) {
      setFetchError({ view: target, message: messageOf(cause, "Could not fetch this view.") });
      return false;
    } finally { setFetching(undefined); }
  }, [material.id, material.views, onMaterialChanged, previewId]);

  const select = useCallback((target: MaterialViewId) => {
    if (target === view || fetching !== undefined) return;
    const entry = viewOf(material.views, target);
    if (!entry) return;
    if (entry.status === "ready") { switchTo(target); return; }
    void fetchView(target).then((stored) => { if (stored) switchTo(target); });
  }, [fetchView, fetching, material.views, switchTo, view]);

  // A link can name a paper's PDF before it has been downloaded. Start on its
  // stored version and switch only after the requested view is ready.
  const initialTarget = useRef(place?.view);
  useEffect(() => {
    const target = initialTarget.current;
    initialTarget.current = undefined;
    if (target && target !== view) select(target);
    else if (place) place.view = view;
  }, [place, select, view]);

  const fetch = useCallback(async (target: MaterialViewId) => { await fetchView(target); }, [fetchView]);

  const makePrimary = useCallback(async (target: MaterialViewId) => {
    if (previewId) throw new Error("Save to your library before changing the primary view.");
    const record = await read.setPrimaryView(material.id, target);
    onMaterialChanged?.(record);
  }, [material.id, onMaterialChanged, previewId]);

  const dismissFetchError = useCallback(() => setFetchError(undefined), []);

  return { view, views: material.views, primaryView: material.primaryView, content, fetching, fetchError, select, fetch, makePrimary, dismissFetchError };
}
