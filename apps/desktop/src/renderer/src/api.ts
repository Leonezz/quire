import type { Annotation, AnnotationPage, AnnotationQuery, MaterialRecord, MaterialSummary, MediaState, OpenUrlResult, ReadApi } from "../../shared/contracts";
import sample from "./dev/sample-material.json";
import samplePdf from "./dev/sample-pdf.json";
import samplePlain from "./dev/sample-plaintext.json";
import { createPreviewM1, PREVIEW_MEDIA_STATE_PREFIX } from "./previewM1";
import { createPreviewM2, previewArtifacts } from "./previewM2";
import { createPreviewFeedback } from "./previewFeedback";
import { createPreviewAccount } from "./previewAccount";
import { createPreviewM3 } from "./previewM3";
import { kindOfRecord } from "./previewMeta";
import { rebuiltArtifacts } from "./previewRebuild";
import { createPreviewUpdates } from "./previewUpdates";
import { createPreviewViews } from "./previewViews";

// tauriBridge provides window.read in the desktop app. Browser previews use
// sample materials and keep their own state in localStorage.
const sampleMaterial = sample as unknown as MaterialRecord;
// The PDF sample's bytes are served from public/dev/sample.pdf (not committed; any PDF placed there works).
const samplePdfMaterial = samplePdf as unknown as MaterialRecord;
// A page the extractor could not read: plain text with a capture, so the rebuild flow has something to rebuild.
const samplePlainMaterial = samplePlain as unknown as MaterialRecord;
const samples = [sampleMaterial, samplePdfMaterial, samplePlainMaterial];
function summaryOf({ id, url, title, byline, publishedAt, fetchedAt, readingMinutes, origin, mediaType, quality, lineage, tags, kind, rebuiltAs, extraction, readyViews }: MaterialRecord): MaterialSummary {
  return { id, url, title, fetchedAt, readingMinutes, origin, mediaType, quality, tags: tags ?? [], kind: kind ?? kindOfRecord({ origin, mediaType, url }), readyViews, ...(byline ? { byline } : {}), ...(publishedAt ? { publishedAt } : {}), ...(lineage ? { lineage } : {}), ...(rebuiltAs ? { rebuiltAs } : {}), ...(extraction ? { extraction } : {}) };
}
const unavailable: OpenUrlResult = { ok: false, code: "PREVIEW_MODE", message: "The engine is not available in the browser preview. Run the desktop app to add material." };

// The evaluation corpus, when exported (EXPORT=1 in eval), is browsable in the preview too.
// A missing export is the normal state of a fresh checkout, so a 404 means "no corpus", nothing else.
async function corpusIndex(): Promise<MaterialSummary[]> {
  const response = await fetch("/dev/corpus/index.json");
  // The Vite dev server answers unknown paths with index.html (200), so the type is the real signal.
  if (response.status === 404 || !(response.headers.get("content-type") ?? "").includes("json")) return [];
  if (!response.ok) throw new Error(`Preview corpus index failed: HTTP ${response.status}`);
  // The exported index predates tags, kinds and views; the M3 overlay (previewM3.ts) fills the tags in from the overrides.
  type IndexEntry = Omit<MaterialSummary, "tags" | "kind" | "readyViews"> & Partial<Pick<MaterialSummary, "readyViews">>;
  return ((await response.json()) as IndexEntry[]).map((entry) => ({ ...entry, tags: [], kind: kindOfRecord(entry), readyViews: entry.readyViews ?? [] }));
}

async function corpusMaterial(id: string): Promise<MaterialRecord | undefined> {
  if (!/^[a-f0-9]{16}$/.test(id)) return undefined;
  const response = await fetch(`/dev/corpus/${id}.json`);
  if (response.status === 404 || !(response.headers.get("content-type") ?? "").includes("json")) return undefined;
  if (!response.ok) throw new Error(`Preview corpus material failed: HTTP ${response.status}`);
  return (await response.json()) as MaterialRecord;
}

function previewAnnotations(materialId: string): Annotation[] {
  try { return JSON.parse(localStorage.getItem(`read:preview-annotations:${materialId}`) ?? "[]") as Annotation[]; }
  catch (error) { throw new Error(`Preview annotations unreadable: ${(error as Error).message}`, { cause: error }); }
}
function writePreviewAnnotations(materialId: string, annotations: Annotation[]) {
  localStorage.setItem(`read:preview-annotations:${materialId}`, JSON.stringify(annotations));
}

function queryPreviewAnnotations({ query = "", titleMatches = [], before, limit = 100 }: AnnotationQuery = {}): AnnotationPage {
  const prefix = "read:preview-annotations:";
  const needle = query.trim().toLowerCase();
  const titles = new Set(titleMatches);
  const matches: Annotation[] = [];
  let skippedFiles = 0;
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const id = key.slice(prefix.length);
    try {
      const notes = previewAnnotations(id);
      if (!Array.isArray(notes) || notes.some((a) => a.materialId !== id || typeof a.quote !== "string" || typeof a.updatedAt !== "string")) {
        skippedFiles++;
        continue;
      }
      matches.push(...notes.filter((a) => !needle || titles.has(id) || a.quote.toLowerCase().includes(needle) || a.note?.toLowerCase().includes(needle)));
    } catch { skippedFiles++; }
  }
  const cursor = (a: Annotation) => [a.updatedAt, a.materialId, a.id].join("/");
  matches.sort((a, b) => cursor(b).localeCompare(cursor(a)));
  const remaining = before ? matches.filter((a) => cursor(a).localeCompare(before.join("/")) < 0) : matches;
  const annotations = remaining.slice(0, Math.max(0, Math.min(limit, 200)));
  return { annotations, total: matches.length, skippedFiles, hasMore: annotations.length < remaining.length };
}

const baseGetMaterial = async (id: string) => [...samples, ...previewArtifacts(), ...rebuiltArtifacts()].find((material) => material.id === id) ?? (await corpusMaterial(id));
const baseListMaterials = async () => [...samples.map(summaryOf), ...previewArtifacts().map(summaryOf), ...rebuiltArtifacts().map(summaryOf), ...(await corpusIndex())];
// Views: the sample article's PDF view is fetched from public/dev/sample.pdf (the same file the PDF sample reads);
// nothing else can be fetched in a browser, and such a fetch is recorded as failed (see previewViews.ts).
const previewViews = createPreviewViews({
  getMaterial: baseGetMaterial, listMaterials: baseListMaterials,
  pdfUrlOf: (id, view) => (view.url.startsWith("/") ? view.url : id === samplePdfMaterial.id ? "/dev/sample.pdf" : undefined),
});
// Metadata overrides, tags, deletion, keep and settings: localStorage (see previewM3.ts). Its list and record
// carry the overrides (over the view statuses) and hide what was deleted, so everything else reads through it.
const previewM3 = createPreviewM3({ getMaterial: previewViews.getMaterial, listMaterials: previewViews.listMaterials });
const previewGetMaterial = previewM3.getMaterial;
const previewListMaterials = previewM3.listMaterials;
const requirePreviewMaterial = async (id: string) => {
  const record = await previewGetMaterial(id);
  if (!record) throw new Error("This material is no longer in the library.");
  return record;
};

const browserPreview: ReadApi = {
  // Sources, Inbox, Queue, events and search: seeded into localStorage (see previewM1.ts).
  ...createPreviewM1({ getMaterial: previewGetMaterial, listMaterials: previewListMaterials }),
  // The agent: unavailable in a browser, or a scripted stream behind the demo switch (see previewM2.ts).
  ...createPreviewM2({ listMaterials: previewListMaterials, getMaterial: previewGetMaterial, markRebuilt: previewM3.markRebuilt }),
  ...previewM3,
  // Updates: a fake newer alpha after a short pause, never installable (see previewUpdates.ts).
  ...createPreviewUpdates(),
  // Rendering feedback: records in localStorage, no bundle, the issue opens in a new tab (see previewFeedback.ts).
  ...createPreviewFeedback({ getMaterial: previewGetMaterial }),
  // The Quire account: signed out, actions need the desktop app (see previewAccount.ts).
  ...createPreviewAccount(),
  version: "preview",
  platform: "browser",
  // The preview paints its own ground (see styles.css), so there is no native appearance to sync.
  setTheme: async () => undefined,
  importCorpus: async () => { throw new Error("The evaluation corpus is imported by the desktop app (Developer menu); the browser preview lists it directly."); },
  openUrl: async () => unavailable,
  previewUrl: async (url) => {
    const target = url.split("#")[0];
    const sample = samples.find((m) => [m.url, m.finalUrl, m.canonicalUrl, ...m.aliases ?? []].includes(target));
    const match = sample ?? (await previewListMaterials()).find((m) => m.url === target);
    if (!match) throw new Error("Reading new links requires the desktop app.");
    return { material: await requirePreviewMaterial(match.id) };
  },
  savePreview: async () => { throw new Error("Saving new links requires the desktop app."); },
  discardPreview: async () => undefined,
  openFile: async () => unavailable,
  getMaterial: previewGetMaterial,
  // Preview annotations live in localStorage so the reading flow can be exercised without the engine.
  listAnnotations: async (materialId) => previewAnnotations(materialId),
  queryAnnotations: async (filter) => queryPreviewAnnotations(filter),
  saveAnnotation: async (annotation) => {
    const now = new Date().toISOString();
    const existing = previewAnnotations(annotation.materialId);
    const previous = existing.find((item) => item.id === annotation.id);
    const saved = { ...annotation, createdAt: previous?.createdAt ?? now, updatedAt: now };
    writePreviewAnnotations(annotation.materialId, previous ? existing.map((item) => (item.id === saved.id ? saved : item)) : [...existing, saved]);
    return saved;
  },
  deleteAnnotation: async (materialId, id) => { writePreviewAnnotations(materialId, previewAnnotations(materialId).filter((item) => item.id !== id)); },
  // No engine in the preview: images stay placeholders (the page CSP blocks remote hosts anyway), except the
  // sample text view's figure crops, drawn on a canvas.
  resolveImage: async () => undefined,
  getMaterialBytes: previewViews.getMaterialBytes,
  listMaterials: previewListMaterials,
  // Views (previewViews.ts): a fetch (stored, or recorded as failed) or a new primary changes the record, so the list and open readers reload.
  fetchMaterialView: async (id, view) => {
    const result = await previewViews.fetchMaterialView(id, view);
    if (result.ok || result.code !== "VIEW_ALREADY_STORED") previewM3.notifyLibraryChanged();
    return result.ok ? { ok: true, material: await requirePreviewMaterial(id) } : result;
  },
  getMaterialView: previewViews.getMaterialView,
  // The browser preview keeps no artifact revisions.
  getArtifactVersion: async () => undefined,
  restoreArtifactVersion: async () => { throw new Error("The preview keeps no artifact versions."); },
  setPrimaryView: async (id, view) => {
    await previewViews.setPrimaryView(id, view);
    previewM3.notifyLibraryChanged();
    return requirePreviewMaterial(id);
  },
  revertMaterialExtraction: async () => { throw new Error("Reverting agent extraction requires the desktop app."); },
  // The preview keeps no raw captures, so there is nothing to re-extract.
  refreshMaterialExtraction: async (id) => requirePreviewMaterial(id),
  getMediaState: async (materialId) => {
    try {
      const raw = localStorage.getItem(PREVIEW_MEDIA_STATE_PREFIX + materialId);
      return raw ? (JSON.parse(raw) as MediaState) : undefined;
    } catch {
      return undefined;
    }
  },
  listPlaybackPositions: async () => {
    const positions: MediaState[] = [];
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(PREVIEW_MEDIA_STATE_PREFIX)) continue;
      const state = await browserPreview.getMediaState(key.slice(PREVIEW_MEDIA_STATE_PREFIX.length));
      if (state && state.positionSec > 0 && (state.durationSec ?? 0) > 0) positions.push(state);
    }
    return positions;
  },
  saveMediaState: async (state) => {
    try {
      const saved: MediaState = { ...state, updatedAt: state.updatedAt ?? new Date().toISOString() };
      localStorage.setItem(PREVIEW_MEDIA_STATE_PREFIX + state.materialId, JSON.stringify(saved));
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  },
  downloadMediaCache: async () => { throw new Error("Offline media caching requires the desktop app."); },
  removeMediaCache: async (id) => requirePreviewMaterial(id),
  clearMediaCache: async () => 0,
  onMediaCacheProgress: () => () => undefined,
  startTranscription: async () => { throw new Error("Speech-to-text transcription requires the desktop app."); },
  cancelTranscription: async () => undefined,
  listTranscriptionJobs: async () => [],
  onTranscribeEvent: () => () => undefined,
  asrModelStatus: async () => ({ model: "base", downloaded: false, localRuntimeReady: false }),
  downloadAsrModel: async () => { throw new Error("Downloading local Whisper models requires the desktop app."); },
  testAsrConnection: async () => { throw new Error("Testing ASR endpoints requires the desktop app."); },
  signInYoutube: async () => { throw new Error("Signing in to YouTube requires the desktop app."); },
  signOutYoutube: async () => previewM3.getSettings(),
  youtubeStageSync: async () => undefined,
  youtubeStageCommand: async () => undefined,
  onYoutubeStageState: () => () => undefined,
};

export const read: ReadApi = typeof window !== "undefined" && "read" in window && window.read ? window.read : browserPreview;
export const isPreview = read.platform === "browser";
