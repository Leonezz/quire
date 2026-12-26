import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { formatMediaClock } from "@read/ui";
import type { Annotation, AnnotationColor, AnnotationKind, MaterialRecord, MaterialViewId } from "../../shared/contracts";
import { promotedAnchor, type ReaderAnchor } from "../../shared/reader-output";
import { read } from "./api";
import { useReaderNavigation } from "./ReaderNavigation";
import { creatorsText, displayDate } from "./materialMeta";
import { deepLinkWithTimestamp } from "./transcriptAnchors";

export const ANNOTATION_COLORS: { color: AnnotationColor; label: string }[] = [
  { color: "#ffd400", label: "Yellow" },
  { color: "#5fb236", label: "Green" },
  { color: "#2ea8e5", label: "Blue" },
  { color: "#e56eee", label: "Pink" },
];

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// A reader may go away while its last edit is being saved. Keep just in-flight edits and failed
// drafts in memory so switching views can neither overwrite a newer edit nor lose a failed one.
interface NoteEdit { annotation: Annotation; saving?: Promise<boolean> }
let edits = new Map<string, NoteEdit>();
const pendingDeletes = new Set<string>();
const listeners = new Set<() => void>();
export const annotationKey = (a: Annotation) => `${a.materialId}/${a.id}`;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
function publish(key: string, edit?: NoteEdit) {
  edits = new Map(edits);
  if (edit) edits.set(key, edit);
  else edits.delete(key);
  for (const listener of listeners) listener();
}

export function useNoteEdits(): ReadonlyMap<string, NoteEdit> {
  return useSyncExternalStore(subscribe, () => edits);
}

/** A reader or the highlights list opened directly from an editor must see its last write. */
export async function waitForNoteWrites(materialId?: string) {
  const pending = Array.from(edits.values()).filter((edit) => !materialId || edit.annotation.materialId === materialId);
  await Promise.all(pending.map((edit) => edit.saving));
}

// All editors and retries share one queue per highlight, even after the reader unmounts.
function saveNote(annotation: Annotation, onSaved?: (saved: Annotation) => void) {
  const key = annotationKey(annotation);
  const previous = edits.get(key);
  const save = async () => {
    try {
      const saved = await read.saveAnnotation(annotation);
      onSaved?.(saved);
      if (edits.get(key)?.annotation === annotation) publish(key);
      return true;
    } catch {
      if (edits.get(key)?.annotation === annotation) publish(key, { annotation });
      return false;
    }
  };
  const saving = (previous?.saving ?? Promise.resolve()).then(save);
  publish(key, { annotation, saving });
  return saving;
}

/** A stale retry button must never enqueue a draft over a newer edit. */
export function retryNoteSave(annotation: Annotation) {
  const key = annotationKey(annotation);
  const edit = edits.get(key);
  if (edit?.annotation !== annotation || edit.saving || pendingDeletes.has(key)) return;
  return saveNote(annotation);
}

/** The material's annotations, loaded once and kept in sync with every save and delete. */
export function useAnnotations(materialId: string) {
  const navigation = useReaderNavigation();
  const savePreview = navigation?.save;
  const reportSaveError = navigation?.reportSaveError;
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const deleting = useRef(new Set<string>());

  useEffect(() => {
    if (savePreview) return;
    let cancelled = false;
    waitForNoteWrites(materialId).then(() => read.listAnnotations(materialId))
      .then((list) => {
        if (cancelled) return;
        // The first save can finish before the initial list request returns.
        setAnnotations((current) => {
          if (!current.length) return list;
          const ids = new Set(list.map((row) => row.id));
          const added = current.filter((a) => a.materialId === materialId && !ids.has(a.id));
          return added.length ? [...list, ...added] : list;
        });
      })
      .catch((cause: unknown) => { if (!cancelled) setError(cause instanceof Error ? cause.message : "Could not load notes."); });
    return () => { cancelled = true; };
  }, [materialId, savePreview]);

  /** `view` names the view the locator belongs to (the one being read); an annotation without it counts as the primary view's. */
  const add = useCallback(async function create(
    input: ReaderAnchor & { kind: AnnotationKind; color: AnnotationColor; note?: string; view?: MaterialViewId },
    onSaved?: (annotation: Annotation) => void,
  ) {
    const savedMaterial = savePreview ? await savePreview(() => void create(input, onSaved)) : undefined;
    if (savePreview && !savedMaterial) return;
    if (savedMaterial && input.view && !savedMaterial.readyViews.includes(input.view)) {
      setError("This view could not be saved. Reopen it before annotating.");
      return;
    }
    let anchor: ReaderAnchor = input;
    if (savedMaterial && input.view && input.view !== "pdf") {
      const owner = { kind: "material" as const, materialId: savedMaterial.id, view: input.view };
      const saved = input.view === savedMaterial.primaryView ? savedMaterial
        : await read.getMaterialView(savedMaterial.id, input.view).catch(() => undefined);
      const promoted = promotedAnchor(input, materialId, owner, saved?.reader, savedMaterial.media);
      if (!promoted) {
        setError("The saved view changed. Reselect the passage to annotate it.");
        return;
      }
      anchor = promoted;
    }
    const draft: Annotation = {
      id: newId(),
      materialId: savedMaterial?.id ?? materialId,
      locator: anchor.locator,
      quote: anchor.quote,
      kind: input.kind,
      color: input.color,
      ...(input.note ? { note: input.note } : {}),
      ...(input.view ? { view: input.view } : {}),
      ...(anchor.timeRange && anchor.mediaClock ? { timeRange: anchor.timeRange, mediaClock: anchor.mediaClock } : {}),
      createdAt: "",
      updatedAt: "",
    };
    // Retrying a failed write reuses the same annotation id and never promotes twice.
    async function write() {
      let saved: Annotation;
      try {
        saved = await read.saveAnnotation(draft);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not save the annotation.";
        if (reportSaveError) reportSaveError(message, () => void write());
        else setError(message);
        return;
      }
      setAnnotations((current) => current.some((item) => item.id === saved.id) ? current : [...current, saved]);
      setError(undefined);
      onSaved?.(saved);
      return saved;
    }
    return write();
  }, [materialId, reportSaveError, savePreview]);

  const updateNote = useCallback((id: string, note: string) => {
    const current = annotations.find((item) => item.id === id);
    // A delete can itself unmount a focused editor. Don't recreate the deleted highlight.
    if (!current || deleting.current.has(id)) return;
    void saveNote({ ...current, note }, (saved) => {
      setAnnotations((list) => list.map((item) => (item.id === id ? saved : item)));
    });
  }, [annotations]);

  const remove = useCallback(async (id: string) => {
    const key = `${materialId}/${id}`;
    if (deleting.current.has(id) || pendingDeletes.has(key)) return;
    // The reader can unmount during deletion and expose its draft in Highlights.
    deleting.current.add(id);
    pendingDeletes.add(key);
    try {
      await edits.get(key)?.saving;
      await read.deleteAnnotation(materialId, id);
      if (edits.has(key)) publish(key);
      setError(undefined);
      setAnnotations((list) => list.filter((item) => item.id !== id));
    } catch {
      deleting.current.delete(id);
      setError("Couldn’t delete the highlight. Try again.");
    } finally {
      pendingDeletes.delete(key);
    }
  }, [materialId]);

  return { annotations, error, add, updateNote, remove };
}

/** Local imports have an internal base URL. Only cite a real URL from their metadata. */
function sourceUrl(material: MaterialRecord): string | undefined {
  return material.meta.url ?? (material.origin === "file" ? undefined : material.finalUrl);
}

/** "Title, Creators, Publication, Date (url)": the source line under a quote and at the top of an export. */
function sourceLine(material: MaterialRecord, startSec?: number): string {
  const meta = material.meta;
  const baseUrl = sourceUrl(material);
  const link = baseUrl && startSec !== undefined ? deepLinkWithTimestamp(baseUrl, startSec) : baseUrl;
  const parts = [material.title, creatorsText(meta.creators), meta.publication ?? "", displayDate(meta.date)].filter(Boolean);
  return `${parts.join(", ")}${link ? ` (${link})` : ""}`;
}

/** `quote — Title, Creators, Publication, Date (link)`: pasteable into any note. */
export function citationFor(material: MaterialRecord, annotation: Pick<Annotation, "quote" | "note" | "timeRange">, section?: string) {
  const stamp = annotation.timeRange ? ` · ${formatMediaClock(annotation.timeRange[0])}` : "";
  const where = section ? ` · ${section}` : "";
  const note = annotation.note ? `\n\n${annotation.note}` : "";
  return `> ${annotation.quote.replace(/\s+/g, " ").trim()}\n\n— ${sourceLine(material, annotation.timeRange?.[0])}${stamp}${where}${note}`;
}

/** Every highlight and note of a material as Markdown, in reading order. */
export function annotationsMarkdown(material: MaterialRecord, annotations: readonly Annotation[]) {
  const header = `# ${material.title}\n\n${sourceLine(material)}\n`;
  const url = sourceUrl(material);
  const body = annotations.map((annotation) => {
    let stamp = "";
    if (annotation.timeRange) {
      const time = formatMediaClock(annotation.timeRange[0]);
      stamp = url ? ` ([${time}](${deepLinkWithTimestamp(url, annotation.timeRange[0])}))` : ` (${time})`;
    }
    return `\n> ${annotation.quote.replace(/\s+/g, " ").trim()}${stamp}\n${annotation.note ? `\n${annotation.note}\n` : ""}`;
  }).join("");
  return `${header}${body}`;
}
