import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { formatMediaClock } from "@read/ui";
import type { Annotation, AnnotationColor, AnnotationKind, MaterialRecord, MaterialViewId } from "../../shared/contracts";
import { read } from "./api";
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
interface NoteEdit { annotation: Annotation; saving?: Promise<void> }
let edits = new Map<string, NoteEdit>();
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

/** The material's annotations, loaded once and kept in sync with every save and delete. */
export function useAnnotations(materialId: string) {
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const deleting = useRef(new Set<string>());

  useEffect(() => {
    let cancelled = false;
    waitForNoteWrites(materialId).then(() => read.listAnnotations(materialId))
      .then((list) => { if (!cancelled) setAnnotations(list); })
      .catch((cause: unknown) => { if (!cancelled) setError(cause instanceof Error ? cause.message : "Could not load notes."); });
    return () => { cancelled = true; };
  }, [materialId]);

  /** `view` names the view the locator belongs to (the one being read); an annotation without it counts as the primary view's. */
  const add = useCallback(async (input: { locator: string; quote: string; kind: AnnotationKind; color: AnnotationColor; note?: string; view?: MaterialViewId; timeRange?: [number, number] }) => {
    const draft: Annotation = {
      id: newId(),
      materialId,
      locator: input.locator,
      quote: input.quote,
      kind: input.kind,
      color: input.color,
      ...(input.note ? { note: input.note } : {}),
      ...(input.view ? { view: input.view } : {}),
      ...(input.timeRange ? { timeRange: input.timeRange } : {}),
      createdAt: "",
      updatedAt: "",
    };
    const saved = await read.saveAnnotation(draft);
    setAnnotations((current) => [...current, saved]);
    return saved;
  }, [materialId]);

  const updateNote = useCallback((id: string, note: string) => {
    const current = annotations.find((item) => item.id === id);
    // A delete can itself unmount a focused editor. Don't recreate the deleted highlight.
    if (!current || deleting.current.has(id)) return;
    const key = annotationKey(current);
    const previous = edits.get(key);
    const annotation = { ...current, note };
    const save = async () => {
      try {
        const saved = await read.saveAnnotation(annotation);
        setAnnotations((list) => list.map((item) => (item.id === id ? saved : item)));
        if (edits.get(key)?.annotation === annotation) publish(key);
      } catch {
        if (edits.get(key)?.annotation === annotation) publish(key, { annotation });
      }
    };
    // A slower first save must never land after a second edit of the same note.
    publish(key, { annotation, saving: (previous?.saving ?? Promise.resolve()).then(save) });
  }, [annotations]);

  const remove = useCallback(async (id: string) => {
    if (deleting.current.has(id)) return;
    deleting.current.add(id);
    const key = `${materialId}/${id}`;
    try {
      await edits.get(key)?.saving;
      await read.deleteAnnotation(materialId, id);
      if (edits.has(key)) publish(key);
      setError(undefined);
      setAnnotations((list) => list.filter((item) => item.id !== id));
    } catch {
      deleting.current.delete(id);
      setError("Couldn’t delete the highlight. Try again.");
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
