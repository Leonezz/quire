import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { CornerUpLeft } from "lucide-react";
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
  type VideoResizeHandle,
  type VideoStageDisplayMode,
} from "@read/ui";
import { ColumnSeparator, OverlayDrawer, PAGE_MIN, PANEL_DEFAULT, PANEL_MAX, PANEL_MIN } from "./ContentPane";
import { OVERLAY_PANEL_BREAKPOINT, useElementBelowBreakpoint } from "./useLayoutMode";
import { ReaderToolbar } from "./ReaderToolbar";
import { installTextAnnotationHighlights, readDocumentReadingPosition, renderedTextQuoteSelection, resolveTextQuoteAnchor, resolveTextQuoteRange, safeExternalUrl, textAnnotationHighlightStyles, useDocumentReadingPosition, type TextAnnotationPlacement } from "@read/reader";
import { ANNOTATION_COLORS, citationFor, useAnnotations } from "./annotations";
import type { NoteDraft } from "./NotesPanel";
import { ReaderInspector, type ReaderPanel } from "./ReaderInspector";
import { hostLabel } from "./ArtifactLineage";
import { bytesLabel } from "./InfoFacts";
import { QualityBanner } from "./RebuildBanner";
import { agentStore } from "./agentStore";
import { useMaterialExtraction } from "./useMaterialExtraction";
import { isLibraryAction, useReaderNavigation } from "./ReaderNavigation";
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
import { blocksBackgroundShortcut, durationLabel, isTypingTarget, materialOriginBadge } from "./format";
import { unfinishedDocumentProgress } from "./readingProgress";
import { PIP_MAX_WIDTH, PIP_MIN_WIDTH, activeChapterOf, mediaStore, useMediaPlayback } from "./mediaStore";
import { createLogger } from "./logger";
import { VIDEO_DOCK_SLOT_ID } from "./YoutubeBridgeHost";

const videoStageLog = createLogger("reader-video");
import { resolveViewAnnotations } from "./mirroredAnnotations";
import { activeParagraphForTime, timeRangeForQuote } from "./transcriptAnchors";
import type { MaterialViewController } from "./useMaterialView";
import { flashQuoteRange, reportQuoteJump, resolveQuoteRange, scrollQuoteIntoView, type MaterialQuoteJump } from "./quoteJump";
import { qualityLabel } from "./qualityLabel";
import { isReportShortcut } from "./keyboardMap";
import { reportSelectionOf, takeLiveSelection, viewportOf, rectOf, type ReportRequest, type ReportSelection } from "./reportRequest";
import { outlineOf, type OutlineEntry } from "./outline";
import { useMaterialTags } from "./useMaterialTags";

const NO_PLACEMENTS: ReadonlyMap<string, TextAnnotationPlacement> = new Map();

function syncDynamicStyle(doc: Document, id: string, css: string) {
  const existing = doc.getElementById(id);
  if (!css) {
    existing?.remove();
    return;
  }
  if (existing) {
    if (existing.textContent !== css) existing.textContent = css;
    return;
  }
  const style = doc.createElement("style");
  style.id = id;
  style.textContent = css;
  doc.head.append(style);
}
const VIDEO_SPLIT_ANCHOR_ID = "quire-video-split-anchor";
const VIDEO_SPLIT_DEFAULT = 460;
const VIDEO_SPLIT_MIN = 340;
const VIDEO_SPLIT_MAX = 780;
const PIP_ASPECT = 16 / 9;
const PIP_MARGIN = 12;
const PIP_CHROME_FRAME = 6;
const PIP_CHROME_EXTRA = 34;

function pipHeightForWidth(width: number): number {
  return Math.round(Math.max(16, width - PIP_CHROME_FRAME) / PIP_ASPECT) + PIP_CHROME_EXTRA;
}

function pipWidthForHeight(height: number): number {
  return Math.round(Math.max(16, height - PIP_CHROME_EXTRA) * PIP_ASPECT) + PIP_CHROME_FRAME;
}

const RESIZE_CURSORS: Record<VideoResizeHandle, string> = {
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  nw: "nwse-resize",
  se: "nwse-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
};

/** The heading whose top has passed the reading line (a little below the viewport top), using binary search over cached headings. */
function currentHeadingFrom(viewport: HTMLElement, headings: readonly HTMLHeadingElement[] | null): string | undefined {
  if (!headings || headings.length === 0) return undefined;
  const line = viewport.getBoundingClientRect().top + 96;
  let low = 0;
  let high = headings.length - 1;
  let match = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (headings[mid]!.getBoundingClientRect().top <= line) {
      match = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return match >= 0 ? headings[match]!.id : undefined;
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
  handledQuoteJump: RefObject<number | undefined>;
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

export function ReaderView({ material, content, views, pendingJump, onJumpDone, onJumpAcross, jumpToQuote, handledQuoteJump, initialPanel, onPanelChange, onBack, onOpenLink, onOpenMaterial, onProgress, onMaterialSaved, onOpenSettings, onReport, trailing }: ReaderProps) {
  const navigation = useReaderNavigation();
  const temporary = Boolean(navigation?.save);
  const place = navigation?.entry.place;
  const positions = place?.documents;
  const viewportRef = useRef<HTMLDivElement>(null);
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const bodyRef = useRef<HTMLDivElement>(null);
  const headingsRef = useRef<HTMLHeadingElement[] | null>(null);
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
  const tags = useMaterialTags(material, onMaterialSaved);
  const toggleTags = tags.onOpenChange;
  const tagsOpen = tags.open;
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
  const { annotations, error: annotationsError, add, updateNote, remove } = useAnnotations(material.id);
  const primaryView = material.primaryView;
  const transcriptContent = content.view === "transcript" ? content : undefined;
  const viewAnnotations = useMemo(
    () => resolveViewAnnotations(annotations, view, primaryView, transcriptContent),
    [annotations, view, primaryView, transcriptContent],
  );
  const shownAnnotation = useCallback((annotation: Annotation) => viewAnnotations.find((entry) => entry.id === annotation.id), [viewAnnotations]);
  const playback = useMediaPlayback();
  const hasMedia = material.media !== undefined;
  const isCurrentMedia = hasMedia && playback.materialId === material.id;
  const [drifted, setDrifted] = useState(false);

  useEffect(() => {
    setDrifted(false);
    if (!material.media) return;
    const cur = mediaStore.getState();
    // Preserve an active background playback session from another material when merely opening this article to read.
    if (
      cur.materialId &&
      cur.materialId !== material.id &&
      (cur.playing || cur.backgroundSession)
    ) {
      return;
    }
    void mediaStore.hydrateMaterial(material);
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
  const [cleanupError, setCleanupError] = useState<string | undefined>(undefined);
  const [youtubeSignIn, setYoutubeSignIn] = useState<{ busy?: boolean; connected?: boolean; error?: string } | undefined>(undefined);
  useEffect(() => { setCleanupError(undefined); setYoutubeSignIn(undefined); }, [material.id]);
  const revealAgentPanel = useCallback(() => {
    setAsked(null);
    setPanel("agent");
    if (prefs.focus) setPrefs({ ...prefs, focus: false });
  }, [prefs, setPrefs]);
  const {
    rebuild,
    rebuildError,
    rebuildSession,
    setRebuildSession,
    onRebuild,
    onReextract,
    onRevertRebuild,
  } = useMaterialExtraction({
    material,
    temporary,
    panelSession,
    onRevealAgentPanel: revealAgentPanel,
    onMaterialSaved,
  });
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
  const artifactVersions = useArtifactVersions(material, content, onMaterialSaved);
  // An artifact that fails while running: the agent reads it, finds the cause and edits it, in the material's conversation.
  const fixArtifact = useCallback((error: string) => {
    setAsked(null); setPanel("agent");
    if (prefs.focus) setPrefs({ ...prefs, focus: false });
    const text = `This artifact fails when it runs, with the error: ${error}\nRead it with material_read, find the cause and fix it with artifact_update.`;
    void agentStore.ask({ context: { kind: "material", materialId: material.id }, task: "ask", text, ...(panelSession ? { sessionId: panelSession } : {}) }).catch(() => undefined);
  }, [material.id, panelSession, prefs, setPrefs]);
  // Focus mode closes the panel; an explicit request for one (button, i / n / ⌘J) leaves focus mode again.
  useEffect(() => { if (prefs.focus) setPanel(null); }, [prefs.focus]);
  useEffect(() => { if (panel !== null && prefs.focus) setPrefs({ ...prefs, focus: false }); }, [panel, prefs, setPrefs]);
  const quality = qualityLabel(material, content);
  const identity = content.reader ? `${material.id}:${view}:${content.reader.schema}` : `${material.id}:${view}`;

  // A material-wide summary can only repair a lost position when the view is unambiguous.
  const [initialProgress] = useState(() => temporary ? undefined : unfinishedDocumentProgress(material.id));
  const { rememberCurrent, returnToPrevious, previousProgress, previewing, readingIntent, clear: leavePreview } =
    useDocumentReadingPosition(viewportRef, identity, {
      positions, persist: !temporary,
      resumeProgress: !hasMedia && material.readyViews.length === 1 && view === material.primaryView ? initialProgress : undefined,
    });
  const previewPassage = useCallback((root: HTMLElement, range: Range) => {
    rememberCurrent();
    readingIntent.current = false;
    scrollQuoteIntoView(root, range);
  }, [readingIntent, rememberCurrent]);

  // Only inject ::highlight() rules for annotation groups actually installed in CSS.highlights.
  useEffect(() => {
    const root = bodyRef.current;
    if (!root || viewAnnotations.length === 0) {
      setPlacements(NO_PLACEMENTS);
      syncDynamicStyle(document, "read-note-highlight-styles", "");
      return;
    }
    const installed = installTextAnnotationHighlights({
      annotations: viewAnnotations.map((annotation) => ({ id: annotation.id, locator: annotation.locator, quote: annotation.quote, kind: annotation.kind, color: annotation.color, ...(annotation.note ? { note: annotation.note } : {}) })),
      namePrefix: "read-note",
      onActivate: (id) => { setActiveAnnotation(id); setPanel("notes"); },
      root,
    });
    syncDynamicStyle(
      root.ownerDocument,
      "read-note-highlight-styles",
      textAnnotationHighlightStyles("read-note", installed.installedNames),
    );
    setPlacements(installed.placements);
    return () => {
      installed.dispose();
      syncDynamicStyle(root.ownerDocument, "read-note-highlight-styles", "");
    };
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
    previewPassage(root, range);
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
  const onNote = (capture: SelectionCapture) => {
    const timeRange = transcriptContent ? timeRangeForQuote(transcriptContent, capture) : undefined;
    void add({ ...capture, kind: "comment", color: ANNOTATION_COLORS[0]!.color, view, ...(timeRange ? { timeRange } : {}) }, (saved) => {
      setPanel("notes");
      setActiveAnnotation(saved.id);
      setNoteDraft({ id: saved.id, value: "" });
    });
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

  const [contentCompleteTick, setContentCompleteTick] = useState(0);
  const onContentComplete = useCallback(() => setContentCompleteTick((n) => n + 1), []);
  const eagerDocument = useMemo(
    () =>
      Boolean(
        pendingJump ||
          jumpToQuote ||
          content.view === "transcript" ||
          (positions?.get(identity)?.top ?? (temporary ? 0 : readDocumentReadingPosition(identity)?.top) ?? 0) > 0,
      ),
    [content.view, identity, jumpToQuote, pendingJump, positions, temporary],
  );

  useEffect(() => {
    headingsRef.current = null;
    const frame = requestAnimationFrame(() => {
      const root = bodyRef.current;
      setOutline(outlineOf(root));
      headingsRef.current = root
        ? Array.from(root.querySelectorAll<HTMLHeadingElement>("h2, h3, h4")).filter((heading) => Boolean(heading.id))
        : [];
      setBodyGeneration((value) => value + 1);
      if (viewportRef.current) {
        setActiveHeading(currentHeadingFrom(viewportRef.current, headingsRef.current));
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [identity, content.reader?.payload, content.markdown, contentCompleteTick]);

  // The jump handed over from another view runs once the body has rendered (bodyGeneration moves past 0).
  useEffect(() => {
    if (!pendingJump || bodyGeneration === 0) return;
    jumpTo(shownAnnotation(pendingJump) ?? pendingJump);
    setPanel("notes");
    onJumpDone();
    // jumpTo reads the current body through refs; the jump is keyed by the request and the body generation.
  }, [pendingJump, bodyGeneration, onJumpDone, shownAnnotation]);

  // A citation's quote: found in the rendered body, it is scrolled to the middle and marked for a moment; each request runs once.
  useEffect(() => {
    const root = bodyRef.current;
    if (!jumpToQuote || bodyGeneration === 0 || !root || jumpToQuote.materialId !== material.id || handledQuoteJump.current === jumpToQuote.nonce) return;
    handledQuoteJump.current = jumpToQuote.nonce;
    const range = resolveQuoteRange(root, jumpToQuote.quote);
    if (range) { previewPassage(root, range); flashQuoteRange(root, range); }
    reportQuoteJump({ materialId: material.id, quote: jumpToQuote.quote, found: range !== undefined });
  }, [jumpToQuote, handledQuoteJump, bodyGeneration, material.id, previewPassage]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let previousTop = viewport.scrollTop;
    let frame = 0;
    const updateVisuals = () => {
      setProgress(Math.round(fractionRef.current * 100));
      setActiveHeading(currentHeadingFrom(viewport, headingsRef.current));
    };
    const onScroll = () => {
      if (!previewing.current) scrollByViewRef.current.set(prevViewRef.current.view, viewport.scrollTop);
      const max = viewport.scrollHeight - viewport.clientHeight;
      const fraction = max > 0 && viewport.clientHeight > 0 ? Math.max(0, Math.min(1, viewport.scrollTop / max)) : 0;
      fractionRef.current = fraction;
      if (readingIntent.current && !previewing.current && view !== "shownotes" && max > 0 && viewport.clientHeight > 0 && viewport.scrollTop !== previousTop) {
        onProgressRef.current?.(fraction);
      }
      previousTop = viewport.scrollTop;
      if (frame === 0) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          updateVisuals();
        });
      }
    };
    const initMax = viewport.scrollHeight - viewport.clientHeight;
    fractionRef.current = initMax > 0 && viewport.clientHeight > 0 ? Math.max(0, Math.min(1, viewport.scrollTop / initMax)) : 0;
    updateVisuals();
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      viewport.removeEventListener("scroll", onScroll);
    };
  }, [identity, previewing, readingIntent, view]);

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
      if (blocksBackgroundShortcut(event)) return;
      if (temporary && isLibraryAction(event)) { event.preventDefault(); return; }
      // ⌥⌘R reports from anywhere in the reader, a note being typed included; a selected passage goes along.
      if (isReportShortcut(event)) { event.preventDefault(); report(takeLiveSelection(bodyRef.current, captureSelection)); return; }
      if (isTypingTarget(event.target)) return;
      if (event.key === "Escape") { event.preventDefault(); if (panel) setPanel(null); else onBack?.(); }
      if (event.key === "t" && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); setTocPinned((pinned) => !pinned); }
      if (event.key === "n" && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); setPanel((open) => (open === "notes" ? null : "notes")); }
      if (event.key === "i" && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); setPanel((open) => (open === "info" ? null : "info")); }
      if (event.key === "#" && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); toggleTags(!tagsOpen); }
      if (hasMedia && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (event.key === "k") { event.preventDefault(); void mediaStore.togglePlay(material); return; }
        if (event.key === "j") { event.preventDefault(); mediaStore.skip(material.media?.kind === "video" ? -10 : -15, material); return; }
        if (event.key === "l") { event.preventDefault(); mediaStore.skip(material.media?.kind === "video" ? 10 : 30, material); return; }
        if (event.key === "[") { event.preventDefault(); mediaStore.stepPlaybackSpeed(-0.25); return; }
        if (event.key === "]") { event.preventDefault(); mediaStore.stepPlaybackSpeed(0.25); return; }
        if (event.key === "m" && material.media?.kind === "video") {
          event.preventDefault();
          toggleVideoSurfaceRef.current();
          return;
        }
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "j") { event.preventDefault(); setPanel((open) => (open === "agent" ? null : "agent")); }
      if ((event.metaKey || event.ctrlKey) && event.key === "f") { event.preventDefault(); setFindOpen(true); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [panel, onBack, report, captureSelection, hasMedia, material, toggleTags, tagsOpen, temporary]);

  // A stable resolver: the surface keys its image cache by resolver identity, so a new function per render
  // would re-request every image on each scroll tick (flicker and layout jumps).
  const resolveImage = useCallback((url: string) => read.resolveImage(url), []);
  const host = hostLabel(material);
  const mediaDur = durationLabel(material.media?.durationSec);
  const originPrefix = material.origin === "agent" ? undefined : materialOriginBadge(material).label;
  const subtitle = [...(originPrefix ? [originPrefix] : []), material.origin === "agent" ? "Agent" : host, `${progress}%`, mediaDur ?? `${content.readingMinutes} min`].join(" · ");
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
  const canCacheOffline = hasMedia && material.media?.provider !== "youtube";
  const cacheState: MediaCacheBadgeState | undefined = canCacheOffline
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
    if (!material.media || material.media.provider === "youtube") return;
    const op = (material.media.cachedBytes ?? 0) > 0
      ? read.removeMediaCache(material.id)
      : read.downloadMediaCache(material.id);
    void op.then(onMaterialSaved).catch(() => undefined);
  }, [material.id, material.media, onMaterialSaved]);

  const isVideo = material.media?.kind === "video";
  const videoOpen = isVideo && isCurrentMedia && playback.videoOpen;
  const videoLayout = isCurrentMedia ? playback.videoLayout : "inline-pip";
  const pipGeometry = playback.pipGeometry;
  const videoSplitOpen = videoOpen && videoLayout === "split" && !prefs.focus;

  const bodyAreaRef = useRef<HTMLDivElement>(null);
  const inlineHeroRef = useRef<HTMLDivElement>(null);
  const stageContainerRef = useRef<HTMLDivElement>(null);
  const pipInteractingRef = useRef(false);
  const scrolledPastRef = useRef(false);
  const toggleVideoSurfaceRef = useRef<() => void>(() => undefined);
  const [scrolledPastInline, setScrolledPastInline] = useState(false);
  const [pipPinned, setPipPinned] = useState(false);
  const [pipDismissed, setPipDismissed] = useState(false);
  const [interactingCursor, setInteractingCursor] = useState<string | undefined>(undefined);
  const [posterSrc, setPosterSrc] = useState<string | undefined>(undefined);
  scrolledPastRef.current = scrolledPastInline;

  useEffect(() => {
    scrolledPastRef.current = false;
    pipInteractingRef.current = false;
    setScrolledPastInline(false);
    setPipPinned(false);
    setPipDismissed(false);
    setInteractingCursor(undefined);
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
    !videoSplitOpen &&
    !artifactVersions.content.artifactBody;

  const wantsPip = !showInlineHero || pipPinned || scrolledPastInline;
  const stageMode: VideoStageDisplayMode = !videoOpen
    ? "hidden"
    : videoSplitOpen
      ? "split"
      : wantsPip
        ? pipDismissed
          ? "hidden"
          : "pip"
        : "inline";

  const inlineHeroState: "cover" | "live" | "pip" | "pip-closed" = !videoOpen
    ? "cover"
    : stageMode === "pip"
      ? "pip"
      : wantsPip && pipDismissed
        ? "pip-closed"
        : "live";

  const handleVideoSlotRef = useCallback(
    (el: HTMLDivElement | null) => {
      mediaStore.setVideoSlotElement(el, material.id);
    },
    [material.id],
  );

  useEffect(() => {
    if (!isCurrentMedia || !isVideo) return;
    videoStageLog.info("stageMode updated", {
      materialId: material.id,
      stageMode,
      inlineHeroState,
      videoOpen,
      wantsPip,
      pipDismissed,
    });
    mediaStore.setVideoNativeControls(true);
  }, [inlineHeroState, isCurrentMedia, isVideo, material.id, pipDismissed, stageMode, videoOpen, wantsPip]);

  const computePipRect = useCallback(
    (areaRect: DOMRect, pageRect: DOMRect, geo = pipGeometry) => {
      const areaW = areaRect.width > 0 ? areaRect.width : 1080;
      const areaH = areaRect.height > 0 ? areaRect.height : 720;
      const maxFitW = Math.max(
        PIP_MIN_WIDTH,
        Math.min(PIP_MAX_WIDTH, areaW - PIP_MARGIN * 2, pipWidthForHeight(areaH - PIP_MARGIN * 2)),
      );
      const width = Math.round(Math.min(maxFitW, Math.max(PIP_MIN_WIDTH, geo.width)));
      const height = pipHeightForWidth(width);
      const freeW = Math.max(0, areaW - width - PIP_MARGIN * 2);
      const freeH = Math.max(0, areaH - height - PIP_MARGIN * 2);

      let left: number;
      let top: number;
      if (geo.xRatio !== undefined && geo.yRatio !== undefined) {
        left = PIP_MARGIN + geo.xRatio * freeW;
        top = PIP_MARGIN + geo.yRatio * freeH;
      } else {
        const defaultRight = pageRect.width > 0 ? pageRect.right - areaRect.left - width - 18 : areaW - width - 18;
        const defaultBottom =
          pageRect.height > 0
            ? pageRect.bottom - areaRect.top - height - (hasMedia ? 86 : 18)
            : areaH - height - (hasMedia ? 86 : 18);
        left = Math.min(PIP_MARGIN + freeW, Math.max(PIP_MARGIN, defaultRight));
        top = Math.min(PIP_MARGIN + freeH, Math.max(PIP_MARGIN, defaultBottom));
      }
      return {
        left: Math.round(left),
        top: Math.round(top),
        width,
        height,
        areaW,
        areaH,
      };
    },
    [hasMedia, pipGeometry],
  );

  const syncStageGeometry = useCallback(() => {
    const stageEl = stageContainerRef.current;
    const areaEl = bodyAreaRef.current;
    if (!stageEl || !areaEl || pipInteractingRef.current) return;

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
    const box = computePipRect(areaRect, pageRect);
    stageEl.style.left = `${box.left}px`;
    stageEl.style.top = `${box.top}px`;
    stageEl.style.width = `${box.width}px`;
    stageEl.style.height = `${box.height}px`;
    stageEl.style.clipPath = "none";
  }, [computePipRect, stageMode]);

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

  // Two-finger trackpad pinch (`ctrlKey` wheel on macOS WebKit) or `⌘ + wheel` scales the floating PiP smoothly around its center.
  useEffect(() => {
    if (stageMode !== "pip") return;
    const stageEl = stageContainerRef.current;
    const areaEl = bodyAreaRef.current;
    if (!stageEl || !areaEl) return;

    const onWheel = (ev: WheelEvent) => {
      if (!ev.ctrlKey && !ev.metaKey) return;
      ev.preventDefault();
      const areaRect = areaEl.getBoundingClientRect();
      const pageRect = viewportRef.current?.getBoundingClientRect() ?? areaRect;
      const cur = computePipRect(areaRect, pageRect, mediaStore.getState().pipGeometry);
      const centerX = cur.left + cur.width / 2;
      const centerY = cur.top + cur.height / 2;
      const factor = Math.exp(-ev.deltaY * 0.008);
      const maxFitW = Math.max(
        PIP_MIN_WIDTH,
        Math.min(PIP_MAX_WIDTH, cur.areaW - PIP_MARGIN * 2, pipWidthForHeight(cur.areaH - PIP_MARGIN * 2)),
      );
      const nextW = Math.round(Math.min(maxFitW, Math.max(PIP_MIN_WIDTH, cur.width * factor)));
      const nextH = pipHeightForWidth(nextW);
      const freeW = Math.max(0, cur.areaW - nextW - PIP_MARGIN * 2);
      const freeH = Math.max(0, cur.areaH - nextH - PIP_MARGIN * 2);
      const nextLeft = Math.min(PIP_MARGIN + freeW, Math.max(PIP_MARGIN, centerX - nextW / 2));
      const nextTop = Math.min(PIP_MARGIN + freeH, Math.max(PIP_MARGIN, centerY - nextH / 2));
      mediaStore.setPipGeometry({
        width: nextW,
        xRatio: freeW > 0 ? (nextLeft - PIP_MARGIN) / freeW : 0,
        yRatio: freeH > 0 ? (nextTop - PIP_MARGIN) / freeH : 0,
      });
    };

    stageEl.addEventListener("wheel", onWheel, { passive: false });
    return () => stageEl.removeEventListener("wheel", onWheel);
  }, [computePipRect, stageMode]);

  const handlePipDragStart = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || stageMode !== "pip") return;
      const stageEl = stageContainerRef.current;
      const areaEl = bodyAreaRef.current;
      if (!stageEl || !areaEl) return;
      try {
        (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
      } catch {
        // Synthetic pointer events in tests may not have an active pointerId
      }

      const areaRect = areaEl.getBoundingClientRect();
      const pageRect = viewportRef.current?.getBoundingClientRect() ?? areaRect;
      const startBox = computePipRect(areaRect, pageRect);
      const startX = event.clientX;
      const startY = event.clientY;
      let lastLeft = Number.parseFloat(stageEl.style.left);
      let lastTop = Number.parseFloat(stageEl.style.top);
      if (!Number.isFinite(lastLeft)) lastLeft = startBox.left;
      if (!Number.isFinite(lastTop)) lastTop = startBox.top;
      const baseLeft = lastLeft;
      const baseTop = lastTop;
      const freeW = Math.max(0, startBox.areaW - startBox.width - PIP_MARGIN * 2);
      const freeH = Math.max(0, startBox.areaH - startBox.height - PIP_MARGIN * 2);
      let moved = false;

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved) {
          if (Math.hypot(dx, dy) < 3) return;
          moved = true;
          pipInteractingRef.current = true;
          setInteractingCursor("grabbing");
        }
        lastLeft = Math.round(Math.min(PIP_MARGIN + freeW, Math.max(PIP_MARGIN, baseLeft + dx)));
        lastTop = Math.round(Math.min(PIP_MARGIN + freeH, Math.max(PIP_MARGIN, baseTop + dy)));
        stageEl.style.left = `${lastLeft}px`;
        stageEl.style.top = `${lastTop}px`;
      };

      const onEnd = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        if (moved) {
          pipInteractingRef.current = false;
          setInteractingCursor(undefined);
          mediaStore.setPipGeometry({
            xRatio: freeW > 0 ? (lastLeft - PIP_MARGIN) / freeW : 0,
            yRatio: freeH > 0 ? (lastTop - PIP_MARGIN) / freeH : 0,
          });
          requestAnimationFrame(syncStageGeometry);
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [computePipRect, stageMode, syncStageGeometry],
  );

  const handlePipResizeStart = useCallback(
    (handle: VideoResizeHandle, event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || stageMode !== "pip") return;
      event.preventDefault();
      const stageEl = stageContainerRef.current;
      const areaEl = bodyAreaRef.current;
      if (!stageEl || !areaEl) return;
      try {
        (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
      } catch {
        // Synthetic pointer events in tests may not have an active pointerId
      }

      const areaRect = areaEl.getBoundingClientRect();
      const pageRect = viewportRef.current?.getBoundingClientRect() ?? areaRect;
      const startBox = computePipRect(areaRect, pageRect);
      const startLeft = Number.isFinite(Number.parseFloat(stageEl.style.left))
        ? Number.parseFloat(stageEl.style.left)
        : startBox.left;
      const startTop = Number.isFinite(Number.parseFloat(stageEl.style.top))
        ? Number.parseFloat(stageEl.style.top)
        : startBox.top;
      const startW = startBox.width;
      const startH = startBox.height;
      const startRight = startLeft + startW;
      const startBottom = startTop + startH;
      const startCenterX = startLeft + startW / 2;
      const startCenterY = startTop + startH / 2;
      const areaW = startBox.areaW;
      const areaH = startBox.areaH;
      const startX = event.clientX;
      const startY = event.clientY;

      let lastW = startW;
      let lastLeft = startLeft;
      let lastTop = startTop;

      pipInteractingRef.current = true;
      setInteractingCursor(RESIZE_CURSORS[handle]);

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;

        let rawW = startW;
        if (handle === "e") rawW = startW + dx;
        else if (handle === "w") rawW = startW - dx;
        else if (handle === "s") rawW = pipWidthForHeight(startH + dy);
        else if (handle === "n") rawW = pipWidthForHeight(startH - dy);
        else if (handle === "se") rawW = startW + (Math.abs(dx) >= Math.abs(dy) * PIP_ASPECT ? dx : dy * PIP_ASPECT);
        else if (handle === "sw") rawW = startW + (Math.abs(dx) >= Math.abs(dy) * PIP_ASPECT ? -dx : dy * PIP_ASPECT);
        else if (handle === "ne") rawW = startW + (Math.abs(dx) >= Math.abs(dy) * PIP_ASPECT ? dx : -dy * PIP_ASPECT);
        else if (handle === "nw") rawW = startW + (Math.abs(dx) >= Math.abs(dy) * PIP_ASPECT ? -dx : -dy * PIP_ASPECT);

        let maxAllowed = Math.min(PIP_MAX_WIDTH, areaW - PIP_MARGIN * 2, pipWidthForHeight(areaH - PIP_MARGIN * 2));
        if (handle.includes("w")) maxAllowed = Math.min(maxAllowed, startRight - PIP_MARGIN);
        if (handle.includes("e")) maxAllowed = Math.min(maxAllowed, areaW - PIP_MARGIN - startLeft);
        if (handle.includes("n")) maxAllowed = Math.min(maxAllowed, pipWidthForHeight(startBottom - PIP_MARGIN));
        if (handle.includes("s")) maxAllowed = Math.min(maxAllowed, pipWidthForHeight(areaH - PIP_MARGIN - startTop));

        const nextW = Math.round(Math.min(Math.max(PIP_MIN_WIDTH, maxAllowed), Math.max(PIP_MIN_WIDTH, rawW)));
        const nextH = pipHeightForWidth(nextW);

        let nextLeft = startLeft;
        let nextTop = startTop;
        if (handle === "w" || handle === "nw" || handle === "sw") nextLeft = startRight - nextW;
        else if (handle === "n" || handle === "s") nextLeft = startCenterX - nextW / 2;

        if (handle === "n" || handle === "nw" || handle === "ne") nextTop = startBottom - nextH;
        else if (handle === "e" || handle === "w") nextTop = startCenterY - nextH / 2;

        const freeW = Math.max(0, areaW - nextW - PIP_MARGIN * 2);
        const freeH = Math.max(0, areaH - nextH - PIP_MARGIN * 2);
        lastW = nextW;
        lastLeft = Math.round(Math.min(PIP_MARGIN + freeW, Math.max(PIP_MARGIN, nextLeft)));
        lastTop = Math.round(Math.min(PIP_MARGIN + freeH, Math.max(PIP_MARGIN, nextTop)));

        stageEl.style.left = `${lastLeft}px`;
        stageEl.style.top = `${lastTop}px`;
        stageEl.style.width = `${lastW}px`;
        stageEl.style.height = `${nextH}px`;
      };

      const onEnd = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        pipInteractingRef.current = false;
        setInteractingCursor(undefined);
        const lastH = pipHeightForWidth(lastW);
        const freeW = Math.max(0, areaW - lastW - PIP_MARGIN * 2);
        const freeH = Math.max(0, areaH - lastH - PIP_MARGIN * 2);
        mediaStore.setPipGeometry({
          width: lastW,
          xRatio: freeW > 0 ? (lastLeft - PIP_MARGIN) / freeW : 0,
          yRatio: freeH > 0 ? (lastTop - PIP_MARGIN) / freeH : 0,
        });
        requestAnimationFrame(syncStageGeometry);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [computePipRect, stageMode, syncStageGeometry],
  );

  const openVideoAt = useCallback((seconds: number) => {
    setDrifted(false);
    setPipDismissed(false);
    mediaStore.unlockMediaGesture();
    if (mediaStore.getState().materialId === material.id) {
      mediaStore.setVideoOpen(true);
      void mediaStore.seekTo(seconds, material, true);
      return;
    }
    void mediaStore.hydrateMaterial(material).then(() => {
      mediaStore.setVideoOpen(true);
      void mediaStore.seekTo(seconds, material, true);
    });
  }, [material]);

  const playFromHero = useCallback(() => {
    setPipDismissed(false);
    mediaStore.unlockMediaGesture();
    if (mediaStore.getState().materialId === material.id) {
      mediaStore.setVideoOpen(true);
      if (!mediaStore.getState().playing) {
        void mediaStore.play(material);
      }
      return;
    }
    void mediaStore.hydrateMaterial(material).then(() => {
      mediaStore.setVideoOpen(true);
      if (!mediaStore.getState().playing) {
        void mediaStore.play(material);
      }
    });
  }, [material]);

  const openFloatingVideo = useCallback(() => {
    setPipDismissed(false);
    setPipPinned(true);
    void mediaStore.hydrateMaterial(material).then(() => {
      mediaStore.setVideoLayout("inline-pip");
      mediaStore.setVideoOpen(true);
    });
  }, [material]);

  const openSplitVideo = useCallback(() => {
    setPipDismissed(false);
    void mediaStore.hydrateMaterial(material).then(() => {
      mediaStore.setVideoLayout("split");
    });
  }, [material]);

  const toggleSplitVideo = useCallback(() => {
    void mediaStore.hydrateMaterial(material).then(() => {
      const cur = mediaStore.getState();
      const next = cur.videoOpen && cur.videoLayout === "split" ? "inline-pip" : "split";
      if (next === "split") setPipDismissed(false);
      mediaStore.setVideoLayout(next);
    });
  }, [material]);

  // Closing the floating PiP (`×`) dismisses ONLY the floating window while keeping the 680px Inline Hero at the top of the article intact.
  const closeFloatingVideo = useCallback(() => {
    setPipPinned(false);
    if (scrolledPastRef.current || !showInlineHero) {
      setPipDismissed(true);
    }
  }, [showInlineHero]);

  const closeSplitVideo = useCallback(() => {
    if (scrolledPastRef.current) setPipDismissed(true);
    mediaStore.setVideoLayout("inline-pip");
  }, []);

  const toggleVideoSurface = useCallback(() => {
    void mediaStore.hydrateMaterial(material).then(() => {
      if (stageMode === "pip") {
        setPipPinned(false);
        setPipDismissed(true);
        return;
      }
      if (stageMode === "split") {
        if (scrolledPastRef.current) setPipDismissed(true);
        mediaStore.setVideoLayout("inline-pip");
        return;
      }
      if (stageMode === "inline") {
        mediaStore.setVideoOpen(false);
        return;
      }
      setPipDismissed(false);
      mediaStore.setVideoOpen(true);
    });
  }, [material, stageMode]);
  toggleVideoSurfaceRef.current = toggleVideoSurface;

  const returnVideoInline = useCallback(() => {
    setPipPinned(false);
    setPipDismissed(false);
    viewportRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  const showInfoPanel = useCallback(() => setPanel("info"), []);
  const pdfView = view === "web" ? views.views.find((entry) => entry.id === "pdf") : undefined;
  const pdfAction = useMemo(() => pdfView ? {
    view: pdfView,
    disabled: views.fetching !== undefined,
    downloading: views.fetching === "pdf",
    failed: pdfView.status === "failed" || views.fetchError?.view === "pdf",
    read: (page?: number) => {
      if (place && page) {
        place.page = page;
        place.pdf.current = undefined;
      }
      views.select("pdf");
    },
  } : undefined, [pdfView, place, views.fetching, views.fetchError, views.select]);
  const originalUrl = view === "web" && material.primaryView !== "web"
    ? views.views.find((entry) => entry.id === "web")?.url
    : material.finalUrl;
  const bylineExtra = useMemo(() => {
    if (material.origin === "agent" || material.origin === "file") return null;
    const safe = originalUrl && safeExternalUrl(originalUrl);
    return safe ? (
      <a href={safe} target="_blank" rel="noreferrer noopener" onClick={(event) => { event.preventDefault(); onOpenLink(safe); }}>Open original ↗</a>
    ) : null;
  }, [material.origin, originalUrl, onOpenLink]);
  const heroNode = useMemo(() => (
    showInlineHero ? (
      <VideoInlineHero
        slotRef={inlineHeroRef}
        state={inlineHeroState}
        posterSrc={posterSrc}
        durationSec={mediaDuration}
        audioPlaying={isCurrentMedia && playback.playing}
        onPlay={playFromHero}
        onOpenPip={openFloatingVideo}
        onOpenSplit={openSplitVideo}
        onReturnInline={returnVideoInline}
      />
    ) : null
  ), [showInlineHero, inlineHeroState, posterSrc, mediaDuration, isCurrentMedia, playback.playing, playFromHero, openFloatingVideo, openSplitVideo, returnVideoInline]);
  const bannerNode = useMemo(() => (
    <>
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
      <QualityBanner material={material} low={quality.low} onOpenLink={onOpenLink} onOpenMaterial={onOpenMaterial} onReport={reportFromChrome} onRebuild={onRebuild} onRevertRebuild={onRevertRebuild} rebuild={rebuild} rebuildError={rebuildError} />
    </>
  ), [artifactVersions, transcription.job, transcription.error, material, isBotGatedYoutube, youtubeSignIn, signInAndRefreshYoutube, isYoutubeAuthError, onOpenSettings, content.view, rebuild, rebuildError, startCleanupTranscript, cleanupError, quality.low, onOpenLink, onOpenMaterial, reportFromChrome, onRebuild, onRevertRebuild]);

  const overlaySidePanels = useElementBelowBreakpoint(bodyAreaRef, OVERLAY_PANEL_BREAKPOINT);
  const inspectorNode = panelOpen ? (
    <ReaderInspector material={material} views={views} panel={panel} onClose={() => setPanel(null)} subject={material.title} agentContext={agentContext} onClearSelection={() => setAsked(null)}
      agentSessionId={rebuildSession} onAgentSessionChange={setPanelSession} onReport={reportFromChrome} onRebuild={onRebuild} onRevertRebuild={onRevertRebuild} rebuild={rebuild} rebuildError={rebuildError}
      annotations={annotations} annotationsError={annotationsError} activeAnnotation={activeAnnotation} noteDraft={noteDraft} onNoteDraftChange={setNoteDraft}
      onJump={(annotation) => { const shown = shownAnnotation(annotation); if (shown) jumpTo(shown); else onJumpAcross(annotation); }} onUpdateNote={updateNote} onDeleteAnnotation={(id) => void remove(id)}
      sectionFor={(annotation) => sectionOf(placedRange(annotation))} placementOf={(annotation) => placements.get(annotation.id)?.status}
      onPlayTime={hasMedia ? seekAndPlay : undefined}
      onMaterialSaved={onMaterialSaved} onOpenLink={onOpenLink} onOpenMaterial={onOpenMaterial} onOpenSettings={onOpenSettings ? () => onOpenSettings("agent") : undefined} />
  ) : null;
  const videoSplitNode = videoSplitOpen ? (
    <VideoSplitStage
      anchorId={VIDEO_SPLIT_ANCHOR_ID}
      title={material.title}
      chapterTitle={mediaChapter}
      chapters={effectiveChapters}
      positionSec={mediaPosition}
      onSelectChapter={seekAndPlay}
      onExitSplit={() => mediaStore.setVideoLayout("inline-pip")}
      onClose={closeSplitVideo}
    />
  ) : null;

  return (
    <div className="@container/reader grid h-full min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[52px_minmax(0,1fr)] overflow-hidden">
      <ReaderToolbar title={material.title} subtitle={subtitle} badge={quality} onReport={reportFromChrome} onRebuild={onRebuild} onReextract={onReextract} onRevertRebuild={onRevertRebuild} tocPinned={tocPinned} onTocChange={setTocPinned} panel={panel} onPanelChange={setPanel} prefs={prefs} onPrefsChange={setPrefs} trailing={trailing} views={viewSwitch} tags={tags} />

      <div ref={bodyAreaRef} className="relative h-full min-h-0 overflow-hidden">
      <SplitGroup id="reader" aria-label="Reader and panel" className="h-full" inert={overlaySidePanels && (panelOpen || videoSplitOpen) ? true : undefined}>
      <SplitPanel id="page" minSize={PAGE_MIN}>
      <main key={material.id} className="@container/page reader-enter relative grid h-full min-h-0 grid-rows-[2px_minmax(0,1fr)] overflow-hidden bg-content">
        <div className="bg-separator-soft">{prefs.focus ? null : <i className="block h-full w-full origin-left bg-accent opacity-80" style={{ transform: `scaleX(${progress / 100})` }} />}</div>
        <Presence show={findOpen}>{findOpen ? <FindBar root={bodyRef.current} generation={bodyGeneration} onClose={() => setFindOpen(false)} /> : null}</Presence>
        <SelectionToolbar root={bodyRef.current} viewport={viewportRef.current} capture={captureSelection} onHighlight={onHighlight} onNote={(capture) => void onNote(capture)} onCopy={onCopyCapture} onAsk={(capture) => { setAsked(capture); setPanel("agent"); }} onReport={(capture, rect) => report(reportSelectionOf(capture, rect))} onListen={onListenCapture} />
        {outline.length > 1 ? (
          <div className="pointer-events-none absolute inset-y-6 right-1.5 z-20 flex items-center">
            <TocRail aria-label="Contents" entries={outline.map((entry) => ({ id: entry.id, label: entry.label, level: entry.level - 1, summary: entry.summary }))} activeId={activeHeading} pinned={tocPinned} resting="hidden" onSelect={(id) => {
              const heading = document.getElementById(id);
              if (!heading) return;
              leavePreview();
              readingIntent.current = true;
              heading.scrollIntoView({ block: "start", behavior: "smooth" });
            }} />
          </div>
        ) : null}
        <ReaderArticle material={material} content={artifactVersions.content} prefs={prefs} resolveImage={resolveImage} onOpenLink={onOpenLink} onReadLink={navigation?.open} onOpenMaterial={onOpenMaterial} viewportRef={viewportRef} bodyRef={bodyRef} onShowSources={showInfoPanel} onFixArtifact={material.origin === "agent" ? fixArtifact : undefined}
          activeParagraphIndex={activeParagraphIndex} onSeekTime={hasMedia ? seekAndPlay : undefined} onSelectKeyframeTime={isVideo ? openVideoAt : undefined}
          eager={eagerDocument} onContentComplete={onContentComplete}
          bylineExtra={bylineExtra} pdfAction={pdfAction}
          hero={heroNode}
          banner={temporary ? undefined : bannerNode} />
        {previousProgress !== undefined && Math.round(previousProgress * 100) !== progress ? (
          <Button size="sm" className={`absolute left-1/2 z-20 -translate-x-1/2 rounded-pill bg-content px-3 shadow-float ${hasMedia ? "bottom-28" : "bottom-4"}`}
            onPress={() => { readingIntent.current = false; returnToPrevious(); }}>
            <CornerUpLeft />Back to reading · {Math.round(previousProgress * 100)}%
          </Button>
        ) : null}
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
              videoOpen={stageMode !== "hidden"}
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
              onToggleVideo={isVideo ? toggleVideoSurface : undefined}
              onToggleVideoSplit={isVideo ? toggleSplitVideo : undefined}
              onToggleCache={canCacheOffline ? toggleMediaCache : undefined}
            />
          </div>
        ) : null}
      </main>
      </SplitPanel>
      {videoSplitOpen && !overlaySidePanels ? (
        <>
          <ColumnSeparator label="Resize video stage" />
          <SplitPanel
            id="video"
            defaultSize={sizes.sizeOf("video", VIDEO_SPLIT_DEFAULT)}
            minSize={VIDEO_SPLIT_MIN}
            maxSize={VIDEO_SPLIT_MAX}
            onResize={sizes.onResize("video")}
          >
            {videoSplitNode}
          </SplitPanel>
        </>
      ) : null}
      {panelOpen && !overlaySidePanels ? (
        <>
          <ColumnSeparator label="Resize panel" />
          <SplitPanel id="inspector" defaultSize={sizes.sizeOf("inspector", PANEL_DEFAULT)} minSize={PANEL_MIN} maxSize={PANEL_MAX} onResize={sizes.onResize("inspector")}>
            {inspectorNode}
          </SplitPanel>
        </>
      ) : null}
      </SplitGroup>
      <Presence show={overlaySidePanels && videoSplitOpen && !panelOpen}>
        {overlaySidePanels && videoSplitOpen && !panelOpen ? (
          <OverlayDrawer onClose={closeSplitVideo} label="Video" allowsNativeVideo>{videoSplitNode}</OverlayDrawer>
        ) : null}
      </Presence>
      <Presence show={overlaySidePanels && panelOpen}>
        {overlaySidePanels && panelOpen ? (
          <OverlayDrawer onClose={() => setPanel(null)} label="Inspector">{inspectorNode}</OverlayDrawer>
        ) : null}
      </Presence>
      {isVideo ? (
        <VideoStageChrome
          containerRef={stageContainerRef}
          slotRef={handleVideoSlotRef}
          slotId={VIDEO_DOCK_SLOT_ID}
          mode={stageMode}
          title={mediaChapter ?? material.title}
          pipZoomed={pipGeometry.width >= 420}
          pipPinned={pipPinned}
          interactingCursor={interactingCursor}
          onPipDragStart={handlePipDragStart}
          onPipResizeStart={handlePipResizeStart}
          onTogglePipZoom={() => mediaStore.togglePipZoom()}
          onToggleSplit={toggleSplitVideo}
          onPinPip={() => { setPipDismissed(false); setPipPinned(true); }}
          onUnpinPip={() => setPipPinned(false)}
          onClose={closeFloatingVideo}
        />
      ) : null}
      </div>
    </div>
  );
}
