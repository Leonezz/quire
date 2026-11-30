import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { extractDescriptionChapters } from "@read/normalize/contract";
import {
  Button,
  CompanionPlayer,
  Presence,
  ShimmerText,
  SplitGroup,
  SplitPanel,
  TocRail,
  VideoInlineHero,
  VideoSplitStage,
  VideoStageChrome,
  useSplitSizes,
  type MediaCacheBadgeState,
  type VideoPipCorner,
  type VideoStageDisplayMode,
} from "@read/ui";
import { ColumnSeparator, PAGE_MIN, PANEL_DEFAULT, PANEL_MAX, PANEL_MIN } from "./ContentPane";
import { ReaderToolbar } from "./ReaderToolbar";
import { installTextAnnotationHighlights, renderedTextQuoteSelection, resolveTextQuoteAnchor, resolveTextQuoteRange, textAnnotationHighlightStyles, useDocumentReadingPosition, type TextAnnotationPlacement } from "@read/reader";
import { ANNOTATION_COLORS, citationFor, useAnnotations } from "./annotations";
import type { NoteDraft } from "./NotesPanel";
import { ReaderInspector, type ReaderPanel } from "./ReaderInspector";
import { hostLabel } from "./ArtifactLineage";
import { bytesLabel } from "./InfoFacts";
import { QualityBanner, canRebuild, type RebuildState } from "./RebuildBanner";
import { agentStore, useAgentRun } from "./agentStore";
import { transcribeStore, useTranscriptionJob } from "./transcribeStore";
import type { SettingsSection } from "./SettingsSheet";
import { SelectionToolbar, type SelectionCapture } from "./SelectionToolbar";
import type { AgentContext, Annotation } from "../../shared/contracts";
import { FindBar } from "./FindBar";
import { useReadingPrefs } from "./readingPrefs";
import { ReaderArticle } from "./ReaderArticle";
import { ArtifactVersionBar, useArtifactVersions } from "./ArtifactVersions";
import { read } from "./api";
import type { MaterialRecord, MaterialViewContent } from "../../shared/contracts";
import { durationLabel } from "./format";
import { activeChapterOf, mediaStore, useMediaPlayback } from "./mediaStore";
import { VIDEO_DOCK_SLOT_ID } from "./YoutubeBridgeHost";
import { mirroredViews, resolveViewAnnotations } from "./mirroredAnnotations";
import { TextViewBanner } from "./TextViewBanner";
import { activeParagraphForTime, timeRangeForQuote } from "./transcriptAnchors";
import type { MaterialViewController } from "./useMaterialView";
import { flashQuoteRange, reportQuoteJump, resolveQuoteRange, scrollQuoteIntoView, type MaterialQuoteJump } from "./quoteJump";
import { qualityLabel } from "./qualityLabel";
import { isReportShortcut } from "./keyboardMap";
import { reportSelectionOf, takeLiveSelection, viewportOf, rectOf, type ReportRequest, type ReportSelection } from "./reportRequest";
import { outlineOf, type OutlineEntry } from "./outline";

const NO_PLACEMENTS: ReadonlyMap<string, TextAnnotationPlacement> = new Map();
const VIDEO_SPLIT_ANCHOR_ID = "quire-video-split-anchor";
const VIDEO_SPLIT_DEFAULT = 460;
const VIDEO_SPLIT_MIN = 340;
const VIDEO_SPLIT_MAX = 780;

/** The heading whose top has passed the reading line (a little below the viewport top). */
function currentHeading(viewport: HTMLElement, root: HTMLElement | null): string | undefined {
  if (!root) return undefined;
  const line = viewport.getBoundingClientRect().top + 96;
  let current: string | undefined;
  for (const heading of root.querySelectorAll<HTMLHeadingElement>("h2, h3, h4")) {
    if (!heading.id) continue;
    if (heading.getBoundingClientRect().top <= line) current = heading.id;
    else break;
  }
  return current;
}

export interface ReaderProps {
  /** The record: title, metadata, origin, the views. */
  material: MaterialRecord;
  /** The body being read: the chosen view's content (the record's own for the primary view). */
  content: MaterialViewContent;
  /** The chosen view and how to switch: the toolbar's segment and the Info panel's list. */
  views: MaterialViewController;
  /** A note on this view to scroll to as soon as the body is up (the Notes panel jumped here from another view); `onJumpDone` once handled. */
  pendingJump?: Annotation | undefined;
  onJumpDone: () => void;
  /** The Notes panel jumps to a note on another view: the owner switches the view and hands the jump to the next reader. */
  onJumpAcross: (annotation: Annotation) => void;
  /** A passage a citation quoted: revealed and flashed once the body is up, and reported through quoteJump.ts. */
  jumpToQuote?: MaterialQuoteJump | undefined;
  /** The panel that was open before a view switch, and where the reader reports its own. */
  initialPanel?: ReaderPanel | null | undefined;
  onPanelChange?: ((panel: ReaderPanel | null) => void) | undefined;
  onBack?: (() => void) | undefined;
  onOpenLink: (url: string) => void;
  /** Opens another library material (a citation in an agent answer, an artifact's source, the rebuilt version); a citation may pass the passage it quotes. */
  onOpenMaterial: (id: string, quote?: string) => void;
  /** Reports the scrolled fraction (0–1) so the owner can record a finished reading. */
  onProgress?: ((fraction: number) => void) | undefined;
  /** The Info panel saved metadata: the owner replaces its record so the header and body follow. */
  onMaterialSaved: (record: MaterialRecord) => void;
  onOpenSettings?: ((section?: SettingsSection) => void) | undefined;
  /**
   * "Report" (⌥⌘R, the selection toolbar, the quality pill, the Info panel, the quality banner): the owner opens the report
   * panel for the current view, with a way to measure this reader at submit time and the passage pointed at, if any.
   */
  onReport: (request: ReportRequest) => void;
  /** The shell's Add · Search icons, at the far right of the toolbar segment. Escape closes the panel, then calls `onBack`. */
  trailing?: ReactNode;
}

export function ReaderView({ material, content, views, pendingJump, onJumpDone, onJumpAcross, jumpToQuote, initialPanel, onPanelChange, onBack, onOpenLink, onOpenMaterial, onProgress, onMaterialSaved, onOpenSettings, onReport, trailing }: ReaderProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const bodyRef = useRef<HTMLDivElement>(null);
  const [panel, setPanel] = useState<ReaderPanel | null>(initialPanel ?? null);
  useEffect(() => { onPanelChange?.(panel); }, [onPanelChange, panel]);
  const view = content.view;
  const sizes = useSplitSizes("reader");
  const [outline, setOutline] = useState<OutlineEntry[]>([]);
  const [activeHeading, setActiveHeading] = useState<string | undefined>(undefined);
  const [tocPinned, setTocPinned] = useState(false);
  const [progress, setProgress] = useState(0);
  // The exact scrolled fraction, for a report's screenshot position (the state above is rounded for the bar).
  const fractionRef = useRef(0);
  const [prefs, setPrefs] = useReadingPrefs();
  const [findOpen, setFindOpen] = useState(false);
  const [bodyGeneration, setBodyGeneration] = useState(0);
  const scrollByViewRef = useRef<Map<string, number>>(new Map());
  const prevViewRef = useRef<{ id: string; view: string }>({ id: material.id, view });
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    if (prevViewRef.current.id !== material.id) {
      scrollByViewRef.current.clear();
      prevViewRef.current = { id: material.id, view };
      return;
    }
    if (prevViewRef.current.view !== view) {
      setFindOpen(false);
      const savedTop = scrollByViewRef.current.get(view) ?? 0;
      prevViewRef.current = { id: material.id, view };
      vp.scrollTop = savedTop;
    }
  }, [material.id, view]);
  const { annotations, error: annotationsError, add, update, remove } = useAnnotations(material.id);
  // This view's notes are anchored in this body, and — when this is the text view — the PDF's notes carried over
  // through the anchors; the Notes panel still lists every view's.
  const primaryView = material.primaryView;
  const textContent = content.view === "text" ? content : undefined;
  const transcriptContent = content.view === "transcript" ? content : undefined;
  const viewAnnotations = useMemo(
    () => resolveViewAnnotations(annotations, view, primaryView, textContent, transcriptContent),
    [annotations, view, primaryView, textContent, transcriptContent],
  );
  const shownAnnotation = useCallback((annotation: Annotation) => viewAnnotations.find((entry) => entry.id === annotation.id), [viewAnnotations]);
  const playback = useMediaPlayback();
  const hasMedia = material.media !== undefined;
  const isCurrentMedia = hasMedia && playback.materialId === material.id;
  const [drifted, setDrifted] = useState(false);

  useEffect(() => {
    mediaStore.setMountedReader(material.id);
    return () => { mediaStore.setMountedReader(undefined); };
  }, [material.id]);

  useEffect(() => {
    setDrifted(false);
    if (material.media) void mediaStore.hydrateMaterial(material);
  }, [material]);

  const activeAnchor = useMemo(
    () => (isCurrentMedia ? activeParagraphForTime(transcriptContent?.timeAnchors, playback.positionSec) : undefined),
    [isCurrentMedia, playback.positionSec, transcriptContent?.timeAnchors],
  );
  const activeParagraphIndex = activeAnchor?.paragraphIndex;
  const [noteDraft, setNoteDraft] = useState<NoteDraft | null>(null);
  const [activeAnnotation, setActiveAnnotation] = useState<string | undefined>(undefined);
  // Where the highlight layer placed each shown note; the Notes panel lists the unplaced ones and takes sections from the rest.
  const [placements, setPlacements] = useState(NO_PLACEMENTS);
  // "Ask about this" narrows the agent's context to the selected passage until it is dropped.
  const [asked, setAsked] = useState<SelectionCapture | null>(null);
  const agentContext: AgentContext = asked ? { kind: "selection", materialId: material.id, quote: asked.quote, locator: asked.locator } : { kind: "material", materialId: material.id };
  // "Rebuild with the agent": the store runs the rebuild in the material's conversation (the one the panel shows, or a new one the
  // panel then opens); the banner follows that run and switches once `rebuiltAs` arrives with the library change.
  const [panelSession, setPanelSession] = useState<string | undefined>(undefined);
  const [rebuildSession, setRebuildSession] = useState<string | undefined>(undefined);
  const [rebuildPhase, setRebuildPhase] = useState<{ kind: "idle" } | { kind: "starting" } | { kind: "failed"; error?: string | undefined }>({ kind: "idle" });
  const [cleanupError, setCleanupError] = useState<string | undefined>(undefined);
  const [youtubeSignIn, setYoutubeSignIn] = useState<{ busy?: boolean; connected?: boolean; error?: string } | undefined>(undefined);
  const rebuildRun = useAgentRun(rebuildSession);
  useEffect(() => { setRebuildSession(undefined); setRebuildPhase({ kind: "idle" }); setCleanupError(undefined); setYoutubeSignIn(undefined); }, [material.id]);
  const rebuildOutcome = rebuildRun?.outcome;
  useEffect(() => { if (rebuildOutcome && rebuildOutcome.status !== "done") setRebuildPhase({ kind: "failed", error: rebuildOutcome.message }); }, [rebuildOutcome]);
  const rebuild: RebuildState = rebuildPhase.kind === "starting" || (rebuildRun !== undefined && rebuildOutcome === undefined) ? "running" : rebuildPhase.kind === "failed" ? "failed" : "idle";
  const transcription = useTranscriptionJob(hasMedia ? material.id : undefined);
  const isYoutubeMaterial = material.media?.provider === "youtube";
  const isBotGatedYoutube = isYoutubeMaterial && material.media?.transcriptOrigin === "absent" && material.media?.durationSec === undefined;
  const isYoutubeAuthError = Boolean(transcription.error && /(sign in to youtube|not a bot|youtube account|stored session)/i.test(transcription.error));
  const signInAndRefreshYoutube = useCallback(async () => {
    const retryTranscribe = isYoutubeAuthError;
    setYoutubeSignIn({ busy: true });
    try {
      await read.signInYoutube();
      transcribeStore.dismissError(material.id);
      let refreshed = undefined;
      if (isYoutubeMaterial) {
        const opened = await read.openUrl(material.finalUrl).catch(() => undefined);
        if (opened?.ok) refreshed = opened.material;
      }
      const rec = refreshed ?? (await read.getMaterial(material.id));
      if (rec) {
        onMaterialSaved(rec);
        if (rec.readyViews.includes("transcript")) {
          if (views.view !== "transcript") views.select("transcript");
          setYoutubeSignIn(undefined);
          return;
        }
      }
      if (retryTranscribe) {
        setYoutubeSignIn(undefined);
        void transcribeStore.start(material.id);
        return;
      }
      setYoutubeSignIn({ connected: true });
    } catch (cause: unknown) {
      const msg = cause instanceof Error ? cause.message : "Could not sign in to YouTube.";
      if (/cancelled/i.test(msg)) {
        setYoutubeSignIn(undefined);
      } else {
        setYoutubeSignIn({ error: msg });
      }
    }
  }, [isYoutubeAuthError, isYoutubeMaterial, material.finalUrl, material.id, onMaterialSaved, views]);
  const viewsRef = useRef(views);
  viewsRef.current = views;
  const prevCompleteRef = useRef<{ id: string; nonce: number | undefined; chunks: number }>({
    id: material.id,
    nonce: transcription.completedNonce,
    chunks: transcription.job?.completedChunks ?? 0,
  });
  useEffect(() => {
    const completedChunks = transcription.job?.completedChunks ?? 0;
    const prev = prevCompleteRef.current;
    if (prev.id !== material.id) {
      prevCompleteRef.current = {
        id: material.id,
        nonce: transcription.completedNonce,
        chunks: completedChunks,
      };
      return;
    }
    const nonceAdvanced =
      transcription.completedNonce !== undefined && transcription.completedNonce !== prev.nonce;
    const chunksAdvanced = Boolean(transcription.job) && completedChunks > prev.chunks;
    prevCompleteRef.current = {
      id: material.id,
      nonce: transcription.completedNonce,
      chunks: completedChunks,
    };
    if (!nonceAdvanced && !chunksAdvanced) return;
    read.getMaterial(material.id)
      .then((rec) => {
        if (!rec) return;
        onMaterialSaved(rec);
        if (nonceAdvanced && rec.readyViews.includes("transcript") && viewsRef.current.view !== "transcript") {
          viewsRef.current.select("transcript");
        }
      })
      .catch(() => undefined);
  }, [material.id, onMaterialSaved, transcription.completedNonce, transcription.job, transcription.job?.completedChunks]);
  const startCleanupTranscript = useCallback(async () => {
    setAsked(null); setPanel("agent"); setCleanupError(undefined);
    if (prefs.focus) setPrefs({ ...prefs, focus: false });
    try {
      const result = await agentStore.ask({
        context: { kind: "material", materialId: material.id },
        task: "cleanup_transcript",
        text: "",
        ...(panelSession ? { sessionId: panelSession } : {}),
      });
      if (!result.ok) { setCleanupError(result.message); return; }
      setRebuildSession(result.sessionId);
    } catch (cause: unknown) {
      setCleanupError(cause instanceof Error ? cause.message : "The agent did not answer.");
    }
  }, [material.id, panelSession, prefs, setPrefs]);
  const startRebuild = useCallback(async () => {
    setAsked(null); setPanel("agent"); setRebuildPhase({ kind: "starting" });
    // Focus mode hides the panel, and the rebuild is worth watching: leave it.
    if (prefs.focus) setPrefs({ ...prefs, focus: false });
    try {
      const result = await agentStore.ask({ context: { kind: "material", materialId: material.id }, task: "rebuild", text: "", ...(panelSession ? { sessionId: panelSession } : {}) });
      if (!result.ok) { setRebuildPhase({ kind: "failed", error: result.message }); return; }
      setRebuildSession(result.sessionId); setRebuildPhase({ kind: "idle" });
    } catch (cause: unknown) { setRebuildPhase({ kind: "failed", error: cause instanceof Error ? cause.message : "The agent did not answer." }); }
  }, [material.id, panelSession, prefs, setPrefs]);
  const onRebuild = canRebuild(material) ? () => void startRebuild() : undefined;
  const artifactVersions = useArtifactVersions(material, content, onMaterialSaved);
  // An artifact that fails while running: the agent reads it, finds the cause and edits it, in the material's conversation.
  const fixArtifact = useCallback((error: string) => {
    setAsked(null); setPanel("agent");
    if (prefs.focus) setPrefs({ ...prefs, focus: false });
    const text = `This artifact fails when it runs, with the error: ${error}\nRead it with material_read, find the cause and fix it with artifact_update.`;
    void agentStore.ask({ context: { kind: "material", materialId: material.id }, task: "ask", text, ...(panelSession ? { sessionId: panelSession } : {}) }).catch(() => undefined);
  }, [material.id, panelSession, prefs, setPrefs]);
  const rebuildError = rebuildPhase.kind === "failed" ? rebuildPhase.error : undefined;
  // Focus mode closes the panel; an explicit request for one (button, i / n / ⌘J) leaves focus mode again.
  useEffect(() => { if (prefs.focus) setPanel(null); }, [prefs.focus]);
  useEffect(() => { if (panel !== null && prefs.focus) setPrefs({ ...prefs, focus: false }); }, [panel, prefs, setPrefs]);
  const quality = qualityLabel(material, content);
  const identity = content.reader ? `${material.id}:${view}:${content.reader.schema}` : `${material.id}:${view}`;

  useDocumentReadingPosition(viewportRef, identity);

  // The ::highlight() rules for notes are generated once per page.
  useEffect(() => {
    if (document.getElementById("read-note-highlight-styles")) return;
    const style = document.createElement("style");
    style.id = "read-note-highlight-styles";
    style.textContent = textAnnotationHighlightStyles("read-note");
    document.head.append(style);
  }, []);

  useEffect(() => {
    const root = bodyRef.current;
    if (!root || viewAnnotations.length === 0) { setPlacements(NO_PLACEMENTS); return; }
    const installed = installTextAnnotationHighlights({
      annotations: viewAnnotations.map((annotation) => ({ id: annotation.id, locator: annotation.locator, quote: annotation.quote, kind: annotation.kind, color: annotation.color, ...(annotation.note ? { note: annotation.note } : {}) })),
      namePrefix: "read-note",
      onActivate: (id) => { setActiveAnnotation(id); setPanel("notes"); },
      root,
    });
    setPlacements(installed.placements);
    return installed.dispose;
  }, [viewAnnotations, bodyGeneration]);

  const sectionOf = (range: Range | undefined) => {
    if (!range) return undefined;
    let node: Node | null = range.startContainer;
    while (node && node !== bodyRef.current) {
      let sibling: Node | null = node;
      while (sibling) {
        if (sibling instanceof HTMLElement && /^H[2-4]$/.test(sibling.tagName)) return sibling.textContent?.trim();
        sibling = sibling.previousSibling;
      }
      node = node.parentNode;
    }
    return undefined;
  };
  const placedRange = (annotation: Annotation) => { const placement = placements.get(annotation.id); return placement && placement.status !== "unplaced" ? placement.range : undefined; };
  const copyText = async (text: string) => { await navigator.clipboard.writeText(text); };
  const jumpTo = (annotation: Annotation) => {
    const root = bodyRef.current;
    if (!root) return;
    // Approximately too: a stale note jumps to where it is drawn; an unplaced one has no jump in the Notes panel.
    const range = resolveTextQuoteAnchor(root, annotation.locator, annotation.quote)?.range;
    if (!range) return;
    (range.startContainer.parentElement ?? root).scrollIntoView({ block: "center", behavior: "smooth" });
    setActiveAnnotation(annotation.id);
  };
  const captureSelection = useCallback((selection: Selection) => {
    const root = bodyRef.current;
    if (!root) return undefined;
    const captured = renderedTextQuoteSelection(root, selection);
    return captured.kind === "capture" ? captured.capture : undefined;
  }, []);
  const onHighlight = (capture: SelectionCapture, color: Annotation["color"]) => {
    const timeRange = transcriptContent ? timeRangeForQuote(transcriptContent, capture) : undefined;
    void add({ ...capture, kind: "highlight", color, view, ...(timeRange ? { timeRange } : {}) });
  };
  const onNote = async (capture: SelectionCapture) => {
    const timeRange = transcriptContent ? timeRangeForQuote(transcriptContent, capture) : undefined;
    const saved = await add({ ...capture, kind: "comment", color: ANNOTATION_COLORS[0]!.color, view, ...(timeRange ? { timeRange } : {}) });
    setPanel("notes");
    setActiveAnnotation(saved.id);
    setNoteDraft({ id: saved.id, value: "" });
  };
  const onCopyCapture = (capture: SelectionCapture) => {
    const range = bodyRef.current ? resolveTextQuoteRange(bodyRef.current, capture.locator, capture.quote) : undefined;
    const timeRange = transcriptContent ? timeRangeForQuote(transcriptContent, capture) : undefined;
    void copyText(citationFor(material, { quote: capture.quote, ...(timeRange ? { timeRange } : {}) }, sectionOf(range)));
  };
  const onListenCapture = hasMedia && transcriptContent?.timeAnchors?.length
    ? (capture: SelectionCapture) => {
        const timeRange = timeRangeForQuote(transcriptContent, capture);
        if (timeRange) void mediaStore.playSnippet(material, timeRange[0], timeRange[1]);
      }
    : undefined;
  const seekAndPlay = useCallback((seconds: number) => {
    setDrifted(false);
    void mediaStore.seekTo(seconds, material, true);
  }, [material]);
  const jumpToCurrentMedia = useCallback(() => {
    setDrifted(false);
    mediaStore.setFollowing(true);
    const root = bodyRef.current;
    if (!root || activeParagraphIndex === undefined) return;
    const paragraphs = root.querySelectorAll<HTMLParagraphElement>(
      ".reader-document > p, .reader-document > section > p",
    );
    paragraphs[activeParagraphIndex]?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeParagraphIndex]);
  // A report measures the viewport when it is submitted, and finds an attached passage again for its box then.
  const measureReport = useCallback((selection: ReportSelection | undefined) => {
    const viewport = viewportOf(viewportRef.current, fractionRef.current);
    const range = selection && bodyRef.current ? resolveTextQuoteRange(bodyRef.current, selection.locator, selection.quote) : undefined;
    return { ...(viewport ? { viewport } : {}), ...(range ? { selectionRect: rectOf(range.getBoundingClientRect()) } : {}) };
  }, []);
  const report = useCallback((selection?: ReportSelection) => onReport({ measure: measureReport, ...(selection ? { selection } : {}) }), [onReport, measureReport]);
  const reportFromChrome = useCallback(() => report(), [report]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      setOutline(outlineOf(bodyRef.current));
      setBodyGeneration((value) => value + 1);
      if (viewportRef.current) {
        setActiveHeading(currentHeading(viewportRef.current, bodyRef.current));
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [identity, content.reader?.payload, content.markdown]);

  // The jump handed over from another view runs once the body has rendered (bodyGeneration moves past 0).
  useEffect(() => {
    if (!pendingJump || bodyGeneration === 0) return;
    jumpTo(shownAnnotation(pendingJump) ?? pendingJump);
    setPanel("notes");
    onJumpDone();
    // jumpTo reads the current body through refs; the jump is keyed by the request and the body generation.
  }, [pendingJump, bodyGeneration, onJumpDone, shownAnnotation]);

  // A citation's quote: found in the rendered body, it is scrolled to the middle and marked for a moment; each request runs once.
  const handledQuoteJump = useRef<number | undefined>(undefined);
  useEffect(() => {
    const root = bodyRef.current;
    if (!jumpToQuote || bodyGeneration === 0 || !root || jumpToQuote.materialId !== material.id || handledQuoteJump.current === jumpToQuote.nonce) return;
    handledQuoteJump.current = jumpToQuote.nonce;
    const range = resolveQuoteRange(root, jumpToQuote.quote);
    if (range) { scrollQuoteIntoView(root, range); flashQuoteRange(root, range); }
    reportQuoteJump({ materialId: material.id, quote: jumpToQuote.quote, found: range !== undefined });
  }, [jumpToQuote, bodyGeneration, material.id]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let idle: number | undefined;
    const onScroll = () => {
      scrollByViewRef.current.set(prevViewRef.current.view, viewport.scrollTop);
      const max = viewport.scrollHeight - viewport.clientHeight;
      const fraction = max > 0 ? Math.min(1, viewport.scrollTop / max) : 1;
      fractionRef.current = fraction;
      setProgress(Math.round(fraction * 100));
      onProgressRef.current?.(fraction);
      setActiveHeading(currentHeading(viewport, bodyRef.current));
      if (idle !== undefined) window.clearTimeout(idle);
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => viewport.removeEventListener("scroll", onScroll);
  }, [material.id]);

  // Manual wheel or touch scrolling during playback pauses auto-follow cleanly instead of fighting the scroll wheel.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !isCurrentMedia || !playback.playing || !playback.following) return;
    const onManualInput = () => setDrifted(true);
    viewport.addEventListener("wheel", onManualInput, { passive: true });
    viewport.addEventListener("touchmove", onManualInput, { passive: true });
    return () => {
      viewport.removeEventListener("wheel", onManualInput);
      viewport.removeEventListener("touchmove", onManualInput);
    };
  }, [isCurrentMedia, playback.playing, playback.following]);

  // Smart Follow: keep the currently spoken paragraph inside the comfortable reading band unless the reader scrolled away.
  useEffect(() => {
    if (!isCurrentMedia || !playback.playing || !playback.following || drifted || activeParagraphIndex === undefined) return;
    const viewport = viewportRef.current;
    const root = bodyRef.current;
    if (!viewport || !root) return;
    const target = root.querySelectorAll<HTMLParagraphElement>(
      ".reader-document > p, .reader-document > section > p",
    )[activeParagraphIndex];
    if (!target) return;
    const vpRect = viewport.getBoundingClientRect();
    const pRect = target.getBoundingClientRect();
    if (pRect.top < vpRect.top + 80 || pRect.bottom > vpRect.bottom - 160) {
      target.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [activeParagraphIndex, drifted, isCurrentMedia, playback.following, playback.playing]);

  // On `document`, not `window`: the shell's own ⌘J listens on the window and yields when a reader already handled it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A sheet (Settings, the feedback report) has its own keys; the reader's single letters stay out of it.
      if (event.target instanceof Element && event.target.closest("[role=dialog]")) return;
      // ⌥⌘R reports from anywhere in the reader, a note being typed included; a selected passage goes along.
      if (isReportShortcut(event)) { event.preventDefault(); report(takeLiveSelection(bodyRef.current, captureSelection)); return; }
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (event.key === "Escape") { event.preventDefault(); if (panel) setPanel(null); else onBack?.(); }
      if (event.key === "t" && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); setTocPinned((pinned) => !pinned); }
      if (event.key === "n" && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); setPanel((open) => (open === "notes" ? null : "notes")); }
      if (event.key === "i" && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); setPanel((open) => (open === "info" ? null : "info")); }
      if (event.key === "v" && !event.metaKey && !event.ctrlKey && !event.altKey && views.views.length > 1) {
        event.preventDefault();
        const idx = views.views.findIndex((entry) => entry.id === view);
        const next = views.views[(idx + 1) % views.views.length];
        if (next) views.select(next.id);
        return;
      }
      if (hasMedia && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (event.key === "k") { event.preventDefault(); void mediaStore.togglePlay(material); return; }
        if (event.key === "j") { event.preventDefault(); mediaStore.skip(material.media?.kind === "video" ? -10 : -15, material); return; }
        if (event.key === "l") { event.preventDefault(); mediaStore.skip(material.media?.kind === "video" ? 10 : 30, material); return; }
        if (event.key === "[") { event.preventDefault(); mediaStore.stepPlaybackSpeed(-0.25); return; }
        if (event.key === "]") { event.preventDefault(); mediaStore.stepPlaybackSpeed(0.25); return; }
        if (event.key === "m" && material.media?.kind === "video") {
          event.preventDefault();
          void mediaStore.hydrateMaterial(material).then(() => mediaStore.toggleVideoOpen());
          return;
        }
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "j") { event.preventDefault(); setPanel((open) => (open === "agent" ? null : "agent")); }
      if ((event.metaKey || event.ctrlKey) && event.key === "f") { event.preventDefault(); setFindOpen(true); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [panel, onBack, report, captureSelection, hasMedia, material, view, views]);

  // A stable resolver: the surface keys its image cache by resolver identity, so a new function per render
  // would re-request every image on each scroll tick (flicker and layout jumps).
  const resolveImage = useCallback((url: string) => read.resolveImage(url), []);
  const host = hostLabel(material);
  const mediaDur = durationLabel(material.media?.durationSec);
  const subtitle = [material.origin === "agent" ? "Agent" : host, `${progress}%`, mediaDur ?? `${content.readingMinutes} min`].join(" · ");
  const viewSwitch = { view, views: views.views, fetching: views.fetching, onSelect: views.select };
  const panelOpen = panel !== null && !prefs.focus;
  const mediaPosition = isCurrentMedia ? playback.positionSec : 0;
  const mediaDuration = (isCurrentMedia && playback.durationSec > 0 ? playback.durationSec : material.media?.durationSec) ?? 0;
  const effectiveChapters = useMemo(() => {
    if (material.media?.chapters?.length) return material.media.chapters;
    if (content.view === "shownotes") {
      const derived = extractDescriptionChapters(content.markdown ?? content.plain ?? "");
      return derived.length > 0 ? derived : undefined;
    }
    return undefined;
  }, [content.markdown, content.plain, content.view, material.media?.chapters]);
  const mediaChapter = activeChapterOf(effectiveChapters, mediaPosition)?.title;
  const cacheState: MediaCacheBadgeState | undefined = hasMedia
    ? playback.cacheProgress?.materialId === material.id && playback.cacheProgress.phase === "downloading"
      ? {
          status: "downloading",
          ...(playback.cacheProgress.totalBytes
            ? { percent: Math.round((playback.cacheProgress.downloadedBytes / playback.cacheProgress.totalBytes) * 100) }
            : {}),
        }
      : (material.media?.cachedBytes ?? 0) > 0
        ? { status: "cached", sizeLabel: bytesLabel(material.media!.cachedBytes!) }
        : { status: "none" }
    : undefined;
  const toggleMediaCache = useCallback(() => {
    if (!material.media) return;
    const op = (material.media.cachedBytes ?? 0) > 0
      ? read.removeMediaCache(material.id)
      : read.downloadMediaCache(material.id);
    void op.then(onMaterialSaved).catch(() => undefined);
  }, [material.id, material.media, onMaterialSaved]);

  const isVideo = material.media?.kind === "video";
  const videoOpen = isVideo && isCurrentMedia && playback.videoOpen;
  const videoDismissed = isCurrentMedia ? playback.videoDismissed : false;
  const videoLayout = isCurrentMedia ? playback.videoLayout : "inline-pip";
  const pipCorner = playback.pipCorner;
  const pipSize = playback.pipSize;
  const videoSplitOpen = videoOpen && videoLayout === "split" && !prefs.focus;

  const bodyAreaRef = useRef<HTMLDivElement>(null);
  const inlineHeroRef = useRef<HTMLDivElement>(null);
  const stageContainerRef = useRef<HTMLDivElement>(null);
  const dragOffsetRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const scrolledPastRef = useRef(false);
  const [scrolledPastInline, setScrolledPastInline] = useState(false);
  const [pipPinned, setPipPinned] = useState(false);
  const [pipDragging, setPipDragging] = useState(false);
  const [posterSrc, setPosterSrc] = useState<string | undefined>(undefined);
  scrolledPastRef.current = scrolledPastInline;

  useEffect(() => {
    scrolledPastRef.current = false;
    setScrolledPastInline(false);
    setPipPinned(false);
    setPipDragging(false);
    dragOffsetRef.current = { dx: 0, dy: 0 };
  }, [material.id]);

  useEffect(() => {
    const vid = isVideo ? material.media?.videoId : undefined;
    if (!vid) {
      setPosterSrc(undefined);
      return;
    }
    let cancelled = false;
    resolveImage(`https://i.ytimg.com/vi/${vid}/hqdefault.jpg`)
      .then((src) => {
        if (!cancelled) setPosterSrc(src);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isVideo, material.media?.videoId]);

  const showInlineHero =
    isVideo &&
    !isBotGatedYoutube &&
    !videoDismissed &&
    !videoSplitOpen &&
    !artifactVersions.content.artifactBody;

  const stageMode: VideoStageDisplayMode = !videoOpen
    ? "hidden"
    : videoSplitOpen
      ? "split"
      : !showInlineHero || pipPinned || scrolledPastInline
        ? "pip"
        : "inline";

  const inlineHeroState: "cover" | "live" | "pip" = !videoOpen
    ? "cover"
    : stageMode === "pip"
      ? "pip"
      : "live";

  const syncStageGeometry = useCallback(() => {
    const stageEl = stageContainerRef.current;
    const areaEl = bodyAreaRef.current;
    if (!stageEl || !areaEl) return;

    if (stageMode === "hidden") {
      stageEl.style.removeProperty("left");
      stageEl.style.removeProperty("top");
      stageEl.style.removeProperty("width");
      stageEl.style.removeProperty("height");
      stageEl.style.clipPath = "none";
      return;
    }

    const areaRect = areaEl.getBoundingClientRect();
    if (stageMode === "split") {
      const splitAnchor = document.getElementById(VIDEO_SPLIT_ANCHOR_ID);
      if (!splitAnchor) return;
      const r = splitAnchor.getBoundingClientRect();
      stageEl.style.left = `${Math.round(r.left - areaRect.left)}px`;
      stageEl.style.top = `${Math.round(r.top - areaRect.top)}px`;
      stageEl.style.width = `${Math.round(r.width)}px`;
      stageEl.style.height = `${Math.round(r.height)}px`;
      stageEl.style.clipPath = "none";
      return;
    }

    if (stageMode === "inline") {
      const anchor = inlineHeroRef.current;
      if (!anchor) return;
      const r = anchor.getBoundingClientRect();
      const vpRect = viewportRef.current?.getBoundingClientRect() ?? areaRect;
      stageEl.style.left = `${Math.round(r.left - areaRect.left)}px`;
      stageEl.style.top = `${Math.round(r.top - areaRect.top)}px`;
      stageEl.style.width = `${Math.round(r.width)}px`;
      stageEl.style.height = `${Math.round(r.height)}px`;
      const clipTop = Math.max(0, vpRect.top - r.top);
      const clipBottom = Math.max(0, r.bottom - vpRect.bottom);
      stageEl.style.clipPath =
        clipTop > 0.5 || clipBottom > 0.5
          ? `inset(${Math.round(clipTop)}px 0px ${Math.round(clipBottom)}px 0px round 14px)`
          : "none";
      return;
    }

    const pageRect = viewportRef.current?.getBoundingClientRect() ?? areaRect;
    const targetW = pipSize === "md" ? 416 : 320;
    const pipW = pageRect.width > 0 ? Math.min(targetW, Math.max(220, pageRect.width - 36)) : targetW;
    const pipH = Math.round((pipW * 9) / 16) + 30;
    const minX = pageRect.left - areaRect.left + 16;
    const maxX = Math.max(minX, pageRect.right - areaRect.left - pipW - 16);
    const minY = pageRect.top - areaRect.top + 14;
    const maxY = Math.max(minY, pageRect.bottom - areaRect.top - pipH - (hasMedia ? 86 : 16));
    const baseX = pipCorner === "bottom-left" || pipCorner === "top-left" ? minX : maxX;
    const baseY = pipCorner === "top-left" || pipCorner === "top-right" ? minY : maxY;
    const clampedX = Math.min(maxX, Math.max(minX, baseX + dragOffsetRef.current.dx));
    const clampedY = Math.min(maxY, Math.max(minY, baseY + dragOffsetRef.current.dy));
    stageEl.style.left = `${Math.round(clampedX)}px`;
    stageEl.style.top = `${Math.round(clampedY)}px`;
    stageEl.style.width = `${Math.round(pipW)}px`;
    stageEl.style.height = `${Math.round(pipH)}px`;
    stageEl.style.clipPath = "none";
  }, [hasMedia, pipCorner, pipSize, stageMode]);

  useEffect(() => {
    if (!isVideo) return;
    const vp = viewportRef.current;
    const checkFoldAndSync = () => {
      const inlineEl = inlineHeroRef.current;
      if (vp && inlineEl && showInlineHero) {
        const vpRect = vp.getBoundingClientRect();
        const inRect = inlineEl.getBoundingClientRect();
        let next = scrolledPastRef.current;
        if (vpRect.height === 0 && inRect.height === 0) {
          next = scrolledPastRef.current ? vp.scrollTop > 180 : vp.scrollTop > 240;
        } else {
          const enterThreshold = vpRect.top + Math.min(120, inRect.height * 0.35);
          const exitThreshold = vpRect.top + Math.min(168, inRect.height * 0.5);
          next = scrolledPastRef.current ? inRect.bottom < exitThreshold : inRect.bottom <= enterThreshold;
        }
        if (next !== scrolledPastRef.current) {
          scrolledPastRef.current = next;
          setScrolledPastInline(next);
        }
      }
      syncStageGeometry();
    };

    checkFoldAndSync();
    const raf = requestAnimationFrame(checkFoldAndSync);
    vp?.addEventListener("scroll", checkFoldAndSync, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(checkFoldAndSync);
      if (bodyAreaRef.current) observer.observe(bodyAreaRef.current);
      if (vp) observer.observe(vp);
      if (inlineHeroRef.current) observer.observe(inlineHeroRef.current);
      if (bodyRef.current) observer.observe(bodyRef.current);
      const splitEl = document.getElementById(VIDEO_SPLIT_ANCHOR_ID);
      if (splitEl) observer.observe(splitEl);
    }
    return () => {
      cancelAnimationFrame(raf);
      vp?.removeEventListener("scroll", checkFoldAndSync);
      observer?.disconnect();
    };
  }, [isVideo, panelOpen, showInlineHero, stageMode, syncStageGeometry, videoSplitOpen]);

  const handlePipPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || stageMode !== "pip") return;
      event.preventDefault();
      const startX = event.clientX;
      const startY = event.clientY;
      dragOffsetRef.current = { dx: 0, dy: 0 };
      setPipDragging(true);

      const onMove = (ev: PointerEvent) => {
        dragOffsetRef.current = { dx: ev.clientX - startX, dy: ev.clientY - startY };
        syncStageGeometry();
      };
      const onEnd = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        const stageEl = stageContainerRef.current;
        const pageEl = viewportRef.current ?? bodyAreaRef.current;
        if (stageEl && pageEl) {
          const sr = stageEl.getBoundingClientRect();
          const pr = pageEl.getBoundingClientRect();
          const cx = sr.left + sr.width / 2;
          const cy = sr.top + sr.height / 2;
          const mx = pr.left + pr.width / 2;
          const my = pr.top + pr.height / 2;
          const nextCorner: VideoPipCorner =
            cy < my
              ? cx < mx
                ? "top-left"
                : "top-right"
              : cx < mx
                ? "bottom-left"
                : "bottom-right";
          mediaStore.setPipCorner(nextCorner);
        }
        dragOffsetRef.current = { dx: 0, dy: 0 };
        setPipDragging(false);
        requestAnimationFrame(syncStageGeometry);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [stageMode, syncStageGeometry],
  );

  const openVideoAt = useCallback((seconds: number) => {
    setDrifted(false);
    void mediaStore.hydrateMaterial(material).then(() => {
      mediaStore.setVideoOpen(true);
      void mediaStore.seekTo(seconds, material, true);
    });
  }, [material]);

  const playFromHero = useCallback(() => {
    void mediaStore.hydrateMaterial(material).then(() => {
      mediaStore.setVideoOpen(true);
      void mediaStore.play(material);
    });
  }, [material]);

  const openSplitVideo = useCallback(() => {
    void mediaStore.hydrateMaterial(material).then(() => {
      mediaStore.setVideoLayout("split");
    });
  }, [material]);

  const toggleSplitVideo = useCallback(() => {
    void mediaStore.hydrateMaterial(material).then(() => {
      const cur = mediaStore.getState();
      const next = cur.videoOpen && cur.videoLayout === "split" ? "inline-pip" : "split";
      mediaStore.setVideoLayout(next);
    });
  }, [material]);

  const hideVideo = useCallback(() => {
    void mediaStore.hydrateMaterial(material).then(() => {
      mediaStore.setVideoOpen(false);
    });
  }, [material]);

  const returnVideoInline = useCallback(() => {
    setPipPinned(false);
    viewportRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  return (
    <div className="grid h-full grid-cols-[minmax(0,1fr)] grid-rows-[52px_minmax(0,1fr)]">
      <ReaderToolbar title={material.title} subtitle={subtitle} badge={quality} onReport={reportFromChrome} onRebuild={onRebuild} tocPinned={tocPinned} onTocChange={setTocPinned} panel={panel} onPanelChange={setPanel} prefs={prefs} onPrefsChange={setPrefs} trailing={trailing} views={viewSwitch} />

      <div ref={bodyAreaRef} className="relative h-full min-h-0 overflow-hidden">
      <SplitGroup id="reader" aria-label="Reader and panel" className="h-full">
      <SplitPanel id="page" minSize={PAGE_MIN}>
      <main key={material.id} className="reader-enter relative grid h-full min-h-0 grid-rows-[2px_minmax(0,1fr)] overflow-hidden bg-content">
        <div className="bg-separator-soft">{prefs.focus ? null : <i className="block h-full bg-accent opacity-80" style={{ width: `${progress}%` }} />}</div>
        <Presence show={findOpen}>{findOpen ? <FindBar root={bodyRef.current} generation={bodyGeneration} onClose={() => setFindOpen(false)} /> : null}</Presence>
        <SelectionToolbar root={bodyRef.current} viewport={viewportRef.current} capture={captureSelection} onHighlight={onHighlight} onNote={(capture) => void onNote(capture)} onCopy={onCopyCapture} onAsk={(capture) => { setAsked(capture); setPanel("agent"); }} onReport={(capture, rect) => report(reportSelectionOf(capture, rect))} onListen={onListenCapture} />
        {outline.length > 1 ? (
          <div className="pointer-events-none absolute inset-y-6 right-1.5 z-20 flex items-center">
            <TocRail aria-label="Contents" entries={outline.map((entry) => ({ id: entry.id, label: entry.label, level: entry.level - 1, summary: entry.summary }))} activeId={activeHeading} pinned={tocPinned} resting="hidden" onSelect={(id) => document.getElementById(id)?.scrollIntoView({ block: "start", behavior: "smooth" })} />
          </div>
        ) : null}
        <ReaderArticle material={material} content={artifactVersions.content} prefs={prefs} resolveImage={resolveImage} onOpenLink={onOpenLink} onOpenMaterial={onOpenMaterial} viewportRef={viewportRef} bodyRef={bodyRef} onShowSources={() => setPanel("info")} onFixArtifact={material.origin === "agent" ? fixArtifact : undefined}
          activeParagraphIndex={activeParagraphIndex} onSeekTime={hasMedia ? seekAndPlay : undefined} onSelectKeyframeTime={isVideo ? openVideoAt : undefined}
          bylineExtra={material.origin === "agent" ? null : <a href={material.finalUrl} onClick={(event) => { event.preventDefault(); onOpenLink(material.finalUrl); }}>Open original ↗</a>}
          hero={showInlineHero ? (
            <VideoInlineHero
              slotRef={inlineHeroRef}
              state={inlineHeroState}
              posterSrc={posterSrc}
              durationSec={mediaDuration}
              onPlay={playFromHero}
              onOpenSplit={openSplitVideo}
              onReturnInline={returnVideoInline}
              onHide={hideVideo}
            />
          ) : null}
          banner={content.view === "text" && content.report
            ? <TextViewBanner report={content.report} onOpenPdf={() => views.select("pdf")} />
            : <>
                <ArtifactVersionBar versions={artifactVersions} />
                {transcription.job ? (
                  <div role="status" className="mb-6 flex flex-wrap items-center justify-between gap-2 rounded-card bg-fill px-3.5 py-2.5 text-[12.5px] text-label-2">
                    <ShimmerText>
                      {transcription.job.phase === "transcribing" && transcription.job.totalChunks > 0
                        ? `Transcribing segment ${transcription.job.completedChunks} of ${transcription.job.totalChunks}…`
                        : "Preparing audio for transcription…"}
                    </ShimmerText>
                    <Button size="sm" variant="quiet" onPress={() => void transcribeStore.cancel(material.id)}>Cancel</Button>
                  </div>
                ) : material.media?.transcriptOrigin === "absent" ? (
                  <div role="status" className="mb-6 grid gap-2 rounded-card bg-fill px-3.5 py-2.5 text-[12.5px] text-label-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {isBotGatedYoutube
                          ? "YouTube hid captions and player details on this network. Sign in to YouTube to load captions, or transcribe the audio."
                          : "No publisher transcript came with this episode. Listen below while reading the show notes."}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {isBotGatedYoutube ? (
                          <Button size="sm" variant="primary" isDisabled={youtubeSignIn?.busy === true} onPress={() => void signInAndRefreshYoutube()}>
                            {youtubeSignIn?.busy ? "Waiting for sign-in…" : "Sign in to YouTube…"}
                          </Button>
                        ) : null}
                        <Button size="sm" onPress={() => void transcribeStore.start(material.id)}>Transcribe</Button>
                      </div>
                    </div>
                    {transcription.error ? (
                      <div role="alert" className="flex flex-wrap items-center gap-2 text-red-text">
                        <span>{transcription.error}</span>
                        {isYoutubeAuthError && !isBotGatedYoutube ? (
                          <Button size="sm" isDisabled={youtubeSignIn?.busy === true} onPress={() => void signInAndRefreshYoutube()}>
                            {youtubeSignIn?.busy ? "Waiting for sign-in…" : "Sign in to YouTube…"}
                          </Button>
                        ) : null}
                        {onOpenSettings ? <Button size="sm" variant="quiet" onPress={() => onOpenSettings(isYoutubeAuthError ? "sources" : "transcription")}>Settings…</Button> : null}
                      </div>
                    ) : null}
                    {youtubeSignIn?.busy ? (
                      <p className="m-0 text-[12px] text-label-3">
                        Finish signing in inside the YouTube window — it closes automatically once YouTube completes login. When macOS asks to access “Quire — Local Encryption Key” in your Keychain (used solely to encrypt your session locally), click Always Allow.
                      </p>
                    ) : youtubeSignIn?.connected ? (
                      <p role="status" className="m-0 text-[12px] text-label-2">
                        YouTube account connected — click Transcribe to start audio transcription.
                      </p>
                    ) : null}
                    {youtubeSignIn?.error ? (
                      <p role="alert" className="m-0 text-red-text">{youtubeSignIn.error}</p>
                    ) : null}
                  </div>
                ) : (material.media?.transcriptOrigin === "auto_captions" || material.media?.transcriptOrigin === "local_asr" || material.media?.transcriptOrigin === "cloud_asr") && content.view === "transcript" ? (
                  <div role="status" className="mb-6 grid gap-2 rounded-card bg-fill px-3.5 py-2.5 text-[12.5px] text-label-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>Machine-generated transcript — punctuation, semantic paragraphs and speaker turns can be refined without losing timestamps.</span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(material.media?.transcriptOrigin === "local_asr" || material.media?.transcriptOrigin === "cloud_asr") ? (
                          <Button size="sm" variant="quiet" isDisabled={rebuild === "running"} onPress={() => void transcribeStore.start(material.id)}>Re-transcribe</Button>
                        ) : null}
                        <Button size="sm" isDisabled={rebuild === "running"} onPress={() => void startCleanupTranscript()}>Clean up with the agent</Button>
                      </div>
                    </div>
                    {transcription.error ? <p role="alert" className="m-0 text-red-text">{transcription.error}</p> : null}
                    {cleanupError ? <p role="alert" className="m-0 text-red-text">{cleanupError}</p> : null}
                  </div>
                ) : material.media?.transcriptOrigin === "agent_refined" && content.view === "transcript" ? (
                  <div role="status" className="mb-6 grid gap-2 rounded-card bg-fill px-3.5 py-2 text-[12.5px] text-label-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>Agent-refined transcript — click any margin timestamp to jump playback.</span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button size="sm" variant="quiet" isDisabled={rebuild === "running"} onPress={() => void transcribeStore.start(material.id)}>Re-transcribe</Button>
                        <Button size="sm" variant="quiet" isDisabled={rebuild === "running"} onPress={() => void startCleanupTranscript()}>Refine again</Button>
                      </div>
                    </div>
                    {transcription.error ? <p role="alert" className="m-0 text-red-text">{transcription.error}</p> : null}
                    {cleanupError ? <p role="alert" className="m-0 text-red-text">{cleanupError}</p> : null}
                  </div>
                ) : null}
                <QualityBanner material={material} low={quality.low} onOpenLink={onOpenLink} onOpenMaterial={onOpenMaterial} onReport={reportFromChrome} onRebuild={onRebuild} rebuild={rebuild} rebuildError={rebuildError} />
              </>} />
        {hasMedia ? (
          <div className="pointer-events-none absolute inset-x-4 bottom-3 z-25 flex justify-center">
            <CompanionPlayer
              className="pointer-events-auto w-full max-w-[680px]"
              playing={isCurrentMedia && playback.playing}
              positionSec={mediaPosition}
              durationSec={mediaDuration}
              playbackSpeed={isCurrentMedia ? playback.playbackSpeed : 1}
              skipBackSec={material.media?.kind === "video" ? 10 : 15}
              skipForwardSec={material.media?.kind === "video" ? 10 : 30}
              chapterTitle={mediaChapter}
              following={isCurrentMedia ? playback.following : true}
              drifted={drifted}
              hasVideo={isVideo}
              videoOpen={videoOpen}
              videoSplit={videoSplitOpen}
              cacheState={cacheState}
              onTogglePlay={() => void mediaStore.togglePlay(material)}
              onSeek={(sec) => { setDrifted(false); void mediaStore.seekTo(sec, material, false); }}
              onSkip={(delta) => mediaStore.skip(delta, material)}
              onSpeedChange={(speed) => mediaStore.setPlaybackSpeed(speed)}
              onToggleFollow={transcriptContent?.timeAnchors?.length ? () => {
                if (drifted) {
                  jumpToCurrentMedia();
                } else {
                  mediaStore.setFollowing(!playback.following);
                }
              } : undefined}
              onJumpToCurrent={transcriptContent?.timeAnchors?.length ? jumpToCurrentMedia : undefined}
              onToggleVideo={isVideo ? () => {
                void mediaStore.hydrateMaterial(material).then(() => mediaStore.toggleVideoOpen());
              } : undefined}
              onToggleVideoSplit={isVideo ? toggleSplitVideo : undefined}
              onToggleCache={toggleMediaCache}
            />
          </div>
        ) : null}
      </main>
      </SplitPanel>
      {videoSplitOpen ? (
        <>
          <ColumnSeparator label="Resize video stage" />
          <SplitPanel
            id="video"
            defaultSize={sizes.sizeOf("video", VIDEO_SPLIT_DEFAULT)}
            minSize={VIDEO_SPLIT_MIN}
            maxSize={VIDEO_SPLIT_MAX}
            onResize={sizes.onResize("video")}
          >
            <VideoSplitStage
              anchorId={VIDEO_SPLIT_ANCHOR_ID}
              title={material.title}
              chapterTitle={mediaChapter}
              chapters={effectiveChapters}
              positionSec={mediaPosition}
              onSelectChapter={seekAndPlay}
              onExitSplit={() => mediaStore.setVideoLayout("inline-pip")}
              onClose={hideVideo}
            />
          </SplitPanel>
        </>
      ) : null}
      {panelOpen ? (
        <>
          <ColumnSeparator label="Resize panel" />
          <SplitPanel id="inspector" defaultSize={sizes.sizeOf("inspector", PANEL_DEFAULT)} minSize={PANEL_MIN} maxSize={PANEL_MAX} onResize={sizes.onResize("inspector")}>
            <ReaderInspector material={material} views={views} panel={panel} onClose={() => setPanel(null)} subject={material.title} agentContext={agentContext} onClearSelection={() => setAsked(null)}
              agentSessionId={rebuildSession} onAgentSessionChange={setPanelSession} onReport={reportFromChrome} onRebuild={onRebuild} rebuild={rebuild} rebuildError={rebuildError}
              annotations={annotations} annotationsError={annotationsError} mirroredViews={mirroredViews(view, textContent)} activeAnnotation={activeAnnotation} noteDraft={noteDraft} onNoteDraftChange={setNoteDraft}
              onJump={(annotation) => { const shown = shownAnnotation(annotation); if (shown) jumpTo(shown); else onJumpAcross(annotation); }} onUpdateNote={(id, note) => void update(id, { note })} onDeleteAnnotation={(id) => void remove(id)}
              sectionFor={(annotation) => sectionOf(placedRange(annotation))} placementOf={(annotation) => placements.get(annotation.id)?.status}
              onPlayTime={hasMedia ? seekAndPlay : undefined}
              onMaterialSaved={onMaterialSaved} onOpenLink={onOpenLink} onOpenMaterial={onOpenMaterial} onOpenSettings={onOpenSettings ? () => onOpenSettings("agent") : undefined} />
          </SplitPanel>
        </>
      ) : null}
      </SplitGroup>
      {isVideo ? (
        <VideoStageChrome
          containerRef={stageContainerRef}
          slotId={VIDEO_DOCK_SLOT_ID}
          mode={stageMode}
          title={mediaChapter ?? material.title}
          pipSize={pipSize}
          pipPinned={pipPinned}
          dragging={pipDragging}
          onPipHeaderPointerDown={handlePipPointerDown}
          onTogglePipSize={() => mediaStore.togglePipSize()}
          onToggleSplit={toggleSplitVideo}
          onPinPip={() => setPipPinned(true)}
          onUnpinPip={() => setPipPinned(false)}
          onClose={hideVideo}
        />
      ) : null}
      </div>
    </div>
  );
}
