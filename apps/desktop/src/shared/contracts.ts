// Shared contract for the Tauri bridge and browser preview.
import type {
  ContentNormalizationQuality,
  NormalizationProblem,
  NormalizedMediaChapter,
  TranscriptAnchor,
  TranscriptOrigin,
} from "@read/normalize/contract";

export type { NormalizedMediaChapter, TranscriptAnchor, TranscriptOrigin };

export interface TranscriptTrackRef {
  url: string;
  type: string;
  language?: string;
  rel?: string;
}

export interface MediaState {
  materialId: string;
  positionSec: number;
  durationSec?: number;
  playbackSpeed: number;
  updatedAt: string;
}

export interface MediaCacheProgress {
  materialId: string;
  downloadedBytes: number;
  totalBytes?: number;
  phase: "downloading" | "done" | "error";
  error?: string;
}

export type AsrProvider = "local" | "openai_compatible";

export interface TranscribeJobSnapshot {
  jobId: string;
  materialId: string;
  provider: AsrProvider;
  phase: "preparing" | "transcribing";
  completedChunks: number;
  totalChunks: number;
}

export type TranscribeEvent =
  | { type: "preparing"; jobId: string; materialId: string }
  | { type: "progress"; jobId: string; materialId: string; completedChunks: number; totalChunks: number }
  | { type: "completed"; jobId: string; materialId: string }
  | { type: "failed"; jobId: string; materialId: string; message: string };

export interface AsrModelStatus {
  model: string;
  downloaded: boolean;
  sizeBytes?: number;
  localRuntimeReady: boolean;
}

export interface AsrModelDownloadProgress {
  model: string;
  downloadedBytes: number;
  totalBytes?: number;
}

export interface AsrConnectionTestResult {
  latencyMs: number;
  supportsVerboseJson: boolean;
  model: string;
}

export interface YoutubeStageBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface YoutubeStageSyncInput {
  videoId?: string;
  bounds?: YoutubeStageBounds;
  visible: boolean;
  startSec?: number;
  playbackRate?: number;
  autoplay?: boolean;
}

export type YoutubeStageCommand = "play" | "pause" | "seek" | "rate" | "stop";

export interface YoutubeStageTelemetry {
  seq?: number;
  event: string;
  videoId?: string;
  playing?: boolean;
  ended?: boolean;
  currentTime?: number;
  duration?: number;
  playbackRate?: number;
  adShowing?: boolean;
  error?: string;
}

export interface ReadApiMedia {
  getMediaState: (materialId: string) => Promise<MediaState | undefined>;
  listPlaybackPositions: () => Promise<MediaState[]>;
  saveMediaState: (state: Omit<MediaState, "updatedAt"> & { updatedAt?: string }) => Promise<void>;
  downloadMediaCache: (materialId: string) => Promise<MaterialRecord>;
  removeMediaCache: (materialId: string) => Promise<MaterialRecord>;
  clearMediaCache: () => Promise<number>;
  onMediaCacheProgress: (listener: (progress: MediaCacheProgress) => void) => () => void;
  startTranscription: (materialId: string, provider?: AsrProvider) => Promise<TranscribeJobSnapshot>;
  cancelTranscription: (materialId: string) => Promise<void>;
  listTranscriptionJobs: () => Promise<TranscribeJobSnapshot[]>;
  onTranscribeEvent: (listener: (event: TranscribeEvent) => void) => () => void;
  asrModelStatus: () => Promise<AsrModelStatus>;
  downloadAsrModel: (model: string) => Promise<AsrModelStatus>;
  onAsrModelProgress?: (listener: (progress: AsrModelDownloadProgress) => void) => () => void;
  testAsrConnection: () => Promise<AsrConnectionTestResult>;
  signInYoutube: () => Promise<Settings>;
  signOutYoutube: () => Promise<Settings>;
  youtubeStageSync: (input: YoutubeStageSyncInput) => Promise<void>;
  youtubeStageCommand: (cmd: YoutubeStageCommand, value?: number) => Promise<void>;
  onYoutubeStageState: (listener: (state: YoutubeStageTelemetry) => void) => () => void;
}

export interface MediaInfo {
  kind: "audio" | "video";
  provider: "podcast" | "youtube" | "web";
  streamUrl: string;
  videoId?: string;
  durationSec?: number;
  /** Bytes stored on disk under `<dataDir>/media/<id>.<ext>` when cached for offline playback. */
  cachedBytes?: number;
  transcriptOrigin: TranscriptOrigin;
  chapters?: NormalizedMediaChapter[];
}

export type ExtractionOrigin =
  | "platform_adapter"
  | "learned_recipe"
  | "agent_recipe"
  | "agent_blocks"
  | "agent_payload"
  | "agent_markdown"
  | "generic_fallback";

export interface ExtractionInfo {
  origin: ExtractionOrigin;
  key?: string;
  updatedAt?: string;
  hasPrevious?: boolean;
  /** True when `origin === "learned_recipe"` came from a single-sample rule not yet cross-validated against a 2nd article. */
  provisional?: boolean;
}

export interface MaterialSummary {
  id: string;
  url: string;
  title: string;
  byline?: string;
  publishedAt?: string;
  fetchedAt: string;
  readingMinutes: number;
  origin: "web" | "feed" | "email" | "file" | "agent";
  mediaType: string;
  quality: ContentNormalizationQuality;
  /** Agent artifacts only: the materials the artifact was written from, so every claim has a trail. */
  lineage?: string[];
  /** User tags from the metadata overrides. */
  tags: string[];
  kind: MaterialKind;
  /** Ids of the views that are stored (e.g. ["web", "pdf"]), for list rows. */
  readyViews: MaterialViewId[];
  /** Where it appeared (journal, blog, site), from the effective metadata, for list rows. */
  publication?: string;
  /** Set when the agent rebuilt this material into a cleaner artifact (its id). */
  rebuiltAs?: string;
  /** Agent artifacts only: what kind of document it is and which revision is current. Absent on artifacts written before types (Markdown, version 1). */
  artifact?: ArtifactInfo;
  /** Provenance of the deterministic or agent-extracted Single IR view. */
  extraction?: ExtractionInfo;
}

/**
 * What an agent artifact is. Markdown and code render in the reader; HTML runs in a sandboxed frame
 * (scripts allowed, no network, no access to the app); SVG is drawn as an image.
 */
export type ArtifactType = "markdown" | "code" | "html" | "svg" | "react" | "mermaid";
/** The artifact types that render outside the reader: in the sandbox (html, react, mermaid) or as an image (svg). */
export type CanvasArtifactType = Exclude<ArtifactType, "markdown" | "code">;

export interface ArtifactInfo {
  type: ArtifactType;
  /** Code artifacts: the language of the source, for highlighting. */
  language?: string;
  /** 1 for the first write; each update or rewrite adds one. Earlier revisions are kept beside the record. */
  version: number;
  updatedAt: string;
}

/** Present when the material is a PDF; the bytes live next to the record and are read with getMaterialBytes. */
export interface PdfInfo {
  pages: number;
  byteLength: number;
  textLayer: "available" | "absent";
}

export interface MaterialRecord extends MaterialSummary {
  finalUrl: string;
  /** Other URLs this material was opened by, without tracking parameters: the abs link of a paper read as HTML, a page that shares its DOI. */
  aliases?: string[];
  /** The page's <link rel="canonical"> when it names another page of the same site (never the site's home page). */
  canonicalUrl?: string;
  pdf?: PdfInfo;
  /** Present when the material carries spoken audio or video (a podcast episode, a YouTube video, or an article with an episode). */
  media?: MediaInfo;
  /**
   * The raw page as captured (kept next to the record as <id>.html) so the agent can rebuild from it.
   * `sha256` (the normalizer's contentIdentity) and `fetchedAt` say which bytes, read when; captures
   * from before #27 have neither.
   */
  capture?: { byteLength: number; mediaType: string; sha256?: `sha256:${string}`; fetchedAt?: string };
  /** A paper read from arXiv: the version it is (2 for 2401.01234v2), while `meta.arxivId` stays version-free. */
  arxivVersion?: number;
  /** What the source declared (citation_* / Dublin Core / JSON-LD / Open Graph / arXiv), never edited. */
  extracted: MaterialMeta;
  /** What the user overrode; the top-level fields already carry the effective values. */
  overrides?: MaterialMeta;
  /** extracted with overrides applied; `title`, `byline` (from creators), `publishedAt` (from date) and `tags` above mirror it. */
  meta: MaterialMeta;
  /** Every way to read this material; the record's own content is the `primaryView`. Single-view materials list one entry. */
  views: MaterialView[];
  primaryView: MaterialViewId;
  lang?: string;
  dir?: "ltr" | "rtl";
  /** Reader representation: schema id (`reader.document.v2`) and JSON payload. */
  reader?: { schema: "reader.document.v2"; payload: string };
  /** GitHub-flavoured Markdown for the agent and as the reader fallback. */
  markdown?: string;
  /** Plain text when nothing richer could be produced. */
  plain?: string;
  /** transcript primary view: paragraph anchors mapping `plain` character spans to `[startSec, endSec]` media timestamps. */
  timeAnchors?: TranscriptAnchor[];
  problems: NormalizationProblem[];
  /** Agent artifacts: the source exactly as the agent wrote it (Markdown, code, HTML or SVG); what an update edits. */
  artifactSource?: string;
}

export type OpenUrlResult =
  /** `existing`: the page or file was in the library already and comes back as stored, not fetched again. */
  | { ok: true; material: MaterialRecord; existing?: true }
  | { ok: false; code: string; message: string };

export interface OpenFileInput {
  name: string;
  mediaType: string;
  bytes: Uint8Array;
}

export type AnnotationKind = "highlight" | "underline" | "comment";
export type AnnotationColor = "#ffd400" | "#5fb236" | "#2ea8e5" | "#e56eee";

/** A highlight or a note, anchored by a locator the reader understands (text-quote for pages, pdf-region for PDFs). */
export interface Annotation {
  id: string;
  materialId: string;
  locator: string;
  quote: string;
  note?: string;
  kind: AnnotationKind;
  /** The view the locator belongs to ("web" text-quote, "pdf" regions); absent means the material's primary view. */
  view?: MaterialViewId;
  /** Media materials: `[startSec, endSec]` window of the quoted passage so highlights survive transcript re-punctuation and jump to audio. */
  timeRange?: [startSec: number, endSec: number];
  color: AnnotationColor;
  createdAt: string;
  updatedAt: string;
}

export interface AnnotationQuery {
  query?: string;
  /** IDs whose library titles match the query, in addition to quote and note matches. */
  titleMatches?: string[];
  /** Exclusive cursor in descending order, taken from the previous page's last annotation. */
  before?: [updatedAt: string, materialId: string, id: string];
  /** Defaults to 100, capped at 200. Zero returns the count alone. */
  limit?: number;
}

export interface AnnotationPage {
  annotations: Annotation[];
  total: number;
  hasMore: boolean;
  skippedFiles: number;
}

export type ThemeSource = "system" | "light" | "dark";

export interface CorpusImportResult {
  imported: number;
  skipped: number;
  failed: { slug: string; message: string }[];
}

/** Tauri serves cached images and PDF figure crops from disk under this scheme. */
export const IMAGE_SCHEME = "quire-image";
/** Tauri proxies companion audio and video under this scheme with Range support. */
export const MEDIA_SCHEME = "quire-media";

export interface ReadApi extends ReadApiM1, ReadApiM2, ReadApiM3, ReadApiViews, ReadApiUpdates, ReadApiFeedback, ReadApiMedia, ReadApiAccount {
  version: string;
  platform: string;
  /** The renderer reloads the library after a change such as an import. */
  onLibraryChanged: (listener: () => void) => () => void;
  /** Development only: materialize every snapshot of the evaluation corpus into the library. */
  importCorpus: () => Promise<CorpusImportResult>;
  /** Sync the window's native appearance (vibrancy, menus) with the reading theme. */
  setTheme: (theme: ThemeSource) => Promise<void>;
  openUrl: (url: string) => Promise<OpenUrlResult>;
  openFile: (input: OpenFileInput) => Promise<OpenUrlResult>;
  getMaterial: (id: string) => Promise<MaterialRecord | undefined>;
  /**
   * A remote image as a `quire-image://cache/<key>` URL of its copy in the local cache (fetched once); undefined
   * when it cannot be cached. A text view's figure crop (`quire-figure://<materialId>/<n>.png`) answers with
   * `quire-image://figure/<materialId>/<n>.png` while the crop is on disk. Tauri serves both, so the renderer never
   * holds the bytes as a string.
   */
  resolveImage: (url: string) => Promise<string | undefined>;
  listAnnotations: (materialId: string) => Promise<Annotation[]>;
  queryAnnotations: (filter?: AnnotationQuery) => Promise<AnnotationPage>;
  saveAnnotation: (annotation: Annotation) => Promise<Annotation>;
  deleteAnnotation: (materialId: string, id: string) => Promise<void>;
  /** Raw bytes of a stored PDF; undefined when the material has none. With a view id, that view's bytes. */
  getMaterialBytes: (id: string, view?: MaterialViewId) => Promise<Uint8Array | undefined>;
  listMaterials: () => Promise<MaterialSummary[]>;
}

// ---------------------------------------------------------------------------
// M1: sources, the Inbox / Queue loop, reading events, search.
// ---------------------------------------------------------------------------

export type SourceKind = "feed" | "arxiv" | "podcast" | "youtube" | "email";

export interface SourceConfig {
  /** YouTube channels & playlists: skip Shorts (`<= 60s` or `/shorts/`) during sync (default `true`). */
  ignoreShorts?: boolean;
}

/** A subscription. `locator` is the feed URL, or the arXiv category (e.g. "cs.CL") for kind "arxiv". */
export interface SourceRecord {
  id: string;
  kind: SourceKind;
  locator: string;
  title: string;
  /** The site the feed belongs to, when the feed declares one. */
  siteUrl?: string;
  config?: SourceConfig;
  addedAt: string;
  /** Refresh cadence; the scheduler skips a source whose last sync is younger than this. */
  intervalMinutes: number;
  lastSyncAt?: string;
  lastSuccessAt?: string;
  /** Message of the most recent failed sync; cleared by the next success. */
  lastError?: string;
  /** Consecutive failed syncs. */
  failureCount: number;
  pausedAt?: string;
  itemCount: number;
  /** Full count, independent of the Inbox window. */
  undecidedCount?: number;
  keptCount: number;
  /** Items per week, averaged over the last four weeks of published dates. */
  weeklyRate: number;
}

export interface ItemSignals {
  code?: boolean;
  math?: boolean;
  figures?: boolean;
  lang?: string;
  media?: "audio" | "video";
  enclosureUrl?: string;
  enclosureType?: string;
  durationSec?: number;
  imageUrl?: string;
  hasTranscript?: boolean;
  transcripts?: TranscriptTrackRef[];
  chaptersUrl?: string;
  chapters?: NormalizedMediaChapter[];
  videoId?: string;
}

/**
 * One entry a source produced. Undecided until read, queued or dismissed; the Inbox lists
 * only undecided items, the Queue only queued ones (ordered by queuePosition).
 */
export interface ItemRecord {
  id: string;
  sourceId: string;
  sourceTitle: string;
  sourceKind: SourceKind;
  title: string;
  /** The first sentences of the entry, for the row and the preview. Plain text, at most ~300 chars. */
  gist: string;
  /** Where the full material lives (the article URL, or the arXiv abstract page). */
  link: string;
  publishedAt: string;
  fetchedAt: string;
  readingMinutes: number;
  signals: ItemSignals;
  /** True when the feed carried only a summary; the full text is fetched on Read. */
  summaryOnly: boolean;
  /** Set once the item has been read (opened) at least once. */
  openedAt?: string;
  /** Kept into the library without reading (k); decided, like opened. */
  keptAt?: string;
  finishedAt?: string;
  queuedAt?: string;
  queuePosition?: number;
  dismissedAt?: string;
  /** The library material this item was read as, once it has been opened. */
  materialId?: string;
  introducedBy?: "agent";
}

export type ItemDecision = "queue" | "dismiss" | "unqueue" | "undismiss";

export type SourceDetection =
  | { kind: "feed"; url: string; title?: string }
  | { kind: "podcast"; url: string; title?: string; siteUrl?: string }
  | { kind: "youtube"; url: string; channelId?: string; title?: string }
  | { kind: "arxiv"; category: string; title: string }
  /** A page to read; `feed` is the feed it declares, offered as a subscription beside reading. */
  | { kind: "page"; url: string; feed?: string }
  /** A single podcast episode or video to read now, with its show or channel feed offered alongside when known. */
  | { kind: "episode"; url: string; mediaKind: "audio" | "video"; title?: string; durationSec?: number; feed?: string; feedTitle?: string };

export type AddSourceResult =
  | { ok: true; source: SourceRecord; added: number }
  | { ok: false; code: string; message: string };

export type SyncSourceResult =
  | { ok: true; source: SourceRecord; added: number }
  | { ok: false; code: string; message: string; source: SourceRecord };

export type ReadingEventKind = "opened" | "finished" | "kept" | "queued" | "dismissed";

export interface ReadingEvent {
  id: string;
  kind: ReadingEventKind;
  /** The item id (opened / queued / dismissed) or the material id (finished / kept). */
  ref: string;
  at: string;
}

/** The north star, computed locally: materials read to completion in the current ISO week and the one before. */
export interface ReadingStats {
  weekStart: string;
  finishedThisWeek: number;
  finishedLastWeek: number;
  openedThisWeek: number;
}

export interface SearchHit {
  kind: "material" | "item";
  id: string;
  title: string;
  /** Source or host, then a date when known. */
  subtitle: string;
}

export interface ReadApiM1 {
  /** What a pasted string is: a feed, an arXiv category, or a plain page. Fetches the URL once when needed. */
  detectSource: (input: string) => Promise<SourceDetection>;
  /** Subscribe (feed URL or arXiv category, as detectSource reports it) and run the first sync. */
  addSource: (input: string) => Promise<AddSourceResult>;
  listSources: () => Promise<SourceRecord[]>;
  syncSource: (id: string) => Promise<SyncSourceResult>;
  /** Refresh every source that is due; resolves when all are done. */
  syncAllSources: () => Promise<void>;
  pauseSource: (id: string, paused: boolean) => Promise<SourceRecord>;
  /** Disconnects the source and drops its undecided items; read and kept material stays. */
  removeSource: (id: string) => Promise<void>;
  /** Fires after the scheduler (or an add / sync / decision made elsewhere) changed sources or items. */
  onSourcesChanged: (listener: () => void) => () => void;

  /** Undecided items, newest first. */
  listSourceItems: (id: string) => Promise<ItemRecord[]>;
  listInbox: () => Promise<ItemRecord[]>;
  /** Queued items in queue order. */
  listQueue: () => Promise<ItemRecord[]>;
  getItem: (id: string) => Promise<ItemRecord | undefined>;
  /** Opens a material. Only an explicit Read again clears its completion and rewinds playback. */
  readItem: (id: string, restart?: boolean) => Promise<OpenUrlResult>;
  decideItem: (id: string, decision: ItemDecision) => Promise<ItemRecord>;
  /** The complete new order of the queue, as item ids. */
  reorderQueue: (ids: string[]) => Promise<void>;

  /** finished / kept refer to a material id; the others to an item id. */
  recordReadingEvent: (kind: ReadingEventKind, ref: string) => Promise<ReadingEvent>;
  readingStats: () => Promise<ReadingStats>;

  /** Titles (and bylines / source titles) of materials and items matching every word of the query; at most 50 hits. */
  search: (query: string) => Promise<SearchHit[]>;
}

// ---------------------------------------------------------------------------
// M2: the agent. The engine manages Codex app-server and streams events to the renderer.
// ---------------------------------------------------------------------------

/** What the question is about. The engine turns this into the turn's preamble. */
export type AgentContext =
  | { kind: "library" }
  | { kind: "material"; materialId: string }
  | { kind: "selection"; materialId: string; quote: string; locator: string };

/** Canned intents map to prompt templates; "ask" sends the text as written. */
export type AgentTask = "ask" | "explain" | "verify" | "related" | "summary" | "synthesis" | "rebuild" | "cleanup_transcript";

export interface AgentAttachment {
  name: string;
  mediaType: string;
  /** Base64-encoded file bytes. */
  dataBase64: string;
}

export interface AgentModelInfo {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  supportedReasoningEfforts: string[];
  defaultReasoningEffort?: string;
}

export type AgentSandboxMode = "readOnly" | "workspaceWrite" | "dangerFullAccess";

export interface AgentRequest {
  context: AgentContext;
  task: AgentTask;
  /** The user's words; may be empty for a canned task or when attachments are sent. */
  text: string;
  /** Optional images or files attached to this turn. */
  attachments?: AgentAttachment[];
  /** Library materials the user selected for this turn, in selection order. */
  referenceIds?: string[];
  /** Continue an earlier conversation in the same panel. */
  threadId?: string;
  /** Append to a stored session; omitted starts a new one (the result carries its id). */
  sessionId?: string;
}

export type AgentFailureCode = "AGENT_UNAVAILABLE" | "AUTH_REQUIRED" | "TURN_RUNNING" | "TURN_FAILED" | "TURN_INTERRUPTED" | "TURN_TIMEOUT";

/**
 * agentAsk returns as soon as the turn is running (or could not start). The answer arrives through
 * onAgentEvent and, once finished, as a turn of the session; the caller never waits on this promise for text.
 */
export type AgentResult =
  | { ok: true; sessionId: string; turnId: string }
  | { ok: false; code: AgentFailureCode; message: string };

/** A turn in flight, with everything streamed so far, so a panel mounting later can catch up. */
export interface AgentRun {
  sessionId: string;
  turnId: string;
  threadId?: string;
  task: AgentTask;
  prompt: string;
  referenceIds?: string[];
  /** The answer accumulated from deltas so far. */
  answer: string;
  /** One row per call; a call repeating the row before it folds into it as `count` (shared/agent-tool-rows.ts). */
  tools: { name: string; status: "running" | "done" | "failed"; summary?: string; count?: number }[];
  startedAt: string;
}

export interface AgentStatus {
  /** The codex binary was found and answers `initialize`. */
  available: boolean;
  version?: string;
  /** The signed-in account (email or plan label) when known. */
  account?: string;
  /** Why the agent cannot be used right now, in words the panel can show. */
  reason?: string;
  /** How many turns are running right now (across sessions). */
  running: number;
}

/**
 * Streamed while turns run, to every window. Every event names its session, so the renderer's store
 * routes it whether or not a panel for that session is mounted. `completed` / `failed` are followed by
 * onAgentSessionsChanged once the turn is stored.
 */
export type AgentEvent =
  | { type: "started"; sessionId: string; threadId: string; turnId: string }
  | { type: "delta"; sessionId: string; turnId: string; delta: string }
  | { type: "tool"; sessionId: string; turnId: string; name: string; status: "running" | "done" | "failed"; summary?: string }
  | { type: "completed"; sessionId: string; turnId: string; text: string; sources: string[] }
  | { type: "failed"; sessionId: string; turnId: string; code: AgentFailureCode; message: string };

export interface ReadApiM2 {
  agentStatus: () => Promise<AgentStatus>;
  /** Dynamically lists models available from the connected Codex app-server. */
  agentModels?: () => Promise<AgentModelInfo[]>;
  /** Starts one turn in the named (or a new) session and returns once it is running; see AgentResult. */
  agentAsk: (request: AgentRequest) => Promise<AgentResult>;
  /** Stops the turn running in that session; a no-op when none is. */
  agentInterrupt: (sessionId: string) => Promise<void>;
  /** Every turn in flight with what has streamed so far; a store takes this once and follows onAgentEvent after. */
  listAgentRuns: () => Promise<AgentRun[]>;
  /** Starts the ChatGPT login flow in the browser; resolves once the account is available or with the failure reason. */
  agentLogin: () => Promise<AgentStatus>;
  onAgentEvent: (listener: (event: AgentEvent) => void) => () => void;
  /** The Codex path, model or effort changed, or a sign-in ended: re-read agentStatus(). */
  onAgentStatusChanged: (listener: () => void) => () => void;
  /** A system notification for a finished turn was clicked: show that session. */
  onAgentOpenSession: (listener: (sessionId: string) => void) => () => void;
}

// ---------------------------------------------------------------------------
// M3: metadata, library management, settings, agent sessions, rebuild.
// ---------------------------------------------------------------------------

/**
 * Bibliographic metadata, modelled on Zotero's item types and fields but kept to what a reading
 * app needs. The same shape serves three layers: `extracted` (what the source declared), the
 * user's `overrides`, and `meta` (extracted with overrides applied). A field set to "" in the
 * overrides clears the extracted value; an absent field falls through.
 */
export type MaterialKind =
  | "webpage" | "blogPost" | "newsletter" | "newsArticle"
  | "journalArticle" | "preprint" | "conferencePaper"
  | "book" | "bookSection" | "report" | "thesis" | "document"
  | "podcastEpisode" | "videoRecording"
  /** Written inside Quire (an agent artifact). */
  | "note";

export type CreatorRole = "author" | "editor" | "translator" | "contributor" | "host" | "guest";

export interface Creator {
  role: CreatorRole;
  /** As displayed. When the source gives structured names, `given` and `family` are filled too. */
  name: string;
  given?: string;
  family?: string;
}

export interface MaterialMeta {
  kind?: MaterialKind;
  title?: string;
  shortTitle?: string;
  creators?: Creator[];
  abstract?: string;
  /** Journal, proceedings, blog, newsletter or site title — where it appeared. */
  publication?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  place?: string;
  edition?: string;
  series?: string;
  /** ISO date, or a partial one (YYYY, YYYY-MM) when the source gives no more. */
  date?: string;
  /** When Quire fetched it (the "accessed" date of a citation). */
  accessed?: string;
  language?: string;
  doi?: string;
  arxivId?: string;
  isbn?: string;
  issn?: string;
  url?: string;
  tags?: string[];
  /** A free-form note about the material itself (not an annotation). */
  note?: string;
  /** Anything that fits no field, Zotero style. */
  extra?: string;
  /** Other materials in the library this one relates to. */
  related?: string[];
}

/** Which fields a kind shows, in order (title, creators, abstract, date, language, url, tags, note, extra are always shown). */
export const MATERIAL_KIND_FIELDS: Record<MaterialKind, readonly (keyof MaterialMeta)[]> = {
  webpage: ["publication", "accessed"],
  blogPost: ["publication", "accessed"],
  newsletter: ["publication", "issue", "accessed"],
  newsArticle: ["publication", "place", "accessed"],
  journalArticle: ["publication", "volume", "issue", "pages", "series", "doi", "issn"],
  preprint: ["arxivId", "doi", "publication", "series"],
  conferencePaper: ["publication", "pages", "publisher", "place", "doi", "isbn"],
  book: ["publisher", "place", "edition", "series", "isbn"],
  bookSection: ["publication", "pages", "publisher", "place", "edition", "isbn"],
  report: ["publisher", "place", "series", "doi"],
  thesis: ["publisher", "place"],
  document: ["publisher", "accessed"],
  podcastEpisode: ["publication", "series", "issue", "accessed"],
  videoRecording: ["publication", "series", "accessed"],
  note: [],
};

export interface TagCount { tag: string; count: number }

export interface LibraryFilter {
  /** "pdf" selects application/pdf; "artifact" origin agent; others by origin. */
  kind?: "all" | "articles" | "pdf" | "artifact" | "feed";
  /** Bibliographic kind from the metadata (a finer cut than `kind`). */
  materialKind?: MaterialKind;
  tag?: string;
  /** Every word must match title, byline or tags. */
  query?: string;
  sort?: "fetched" | "published" | "title";
}

export interface Settings {
  /** Minutes between two syncs of the same source (default 30). */
  syncIntervalMinutes: number;
  /** Keep the raw page next to the record so the agent can rebuild it (default true). */
  keepCapture: boolean;
  /** Override the Codex binary; empty means auto-detect. */
  codexPath: string;
  /** Model and reasoning effort passed to Codex; empty means Codex's own default. */
  agentModel: string;
  agentReasoningEffort: "" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | (string & {});
  /** Codex native sandbox policy for agent turns. */
  agentSandboxMode?: AgentSandboxMode;
  /** Where materials, images and the database live (read-only, for the sheet). */
  dataDirectory: string;
  /** Check GitHub Releases for a newer alpha on launch and daily (default true). */
  checkUpdatesAutomatically: boolean;
  /**
   * Who classifies the blocks of a PDF reflow: the built-in rules, or the rules refined by TypeSafe's
   * Jev model over the network for blocks the rules are unsure about (needs the API key; the page
   * text of those blocks leaves the machine). Default "rules".
   */
  reflowJudge: "rules" | "jev";
  /** Whether a TypeSafe API key is stored (the key itself is never returned; it is kept encrypted). */
  typesafeApiKeySet: boolean;
  /** Speech-to-text backend for podcasts & videos without publisher transcripts. */
  asrProvider?: AsrProvider;
  /** OpenAI-compatible `/audio/transcriptions` base URL (HTTPS remote or `http://localhost`). */
  asrBaseUrl?: string;
  /** Model identifier sent to the ASR endpoint (e.g. `whisper-large-v3-turbo` or `FunAudioLLM/SenseVoiceSmall`). */
  asrModel?: string;
  /** Whether an ASR API key is stored in the system Keychain. */
  asrApiKeySet?: boolean;
  /** Local Whisper GGUF model tier (`base` | `small` | `large-v3-turbo`). */
  localWhisperModel?: string;
  /** Automatically remove downloaded offline audio/video files once an episode is marked finished. */
  removeCachedMediaAfterFinish?: boolean;
  /** Whether a YouTube session is stored encrypted in the system Keychain for captions, storyboards, and yt-dlp audio extraction. */
  youtubeConnected?: boolean;
}

/** What updateSettings accepts: every editable field, plus the write-only keys ("" removes them). */
export type SettingsPatch = Partial<Omit<Settings, "dataDirectory" | "typesafeApiKeySet" | "asrApiKeySet" | "youtubeConnected">> & {
  typesafeApiKey?: string;
  asrApiKey?: string;
};

/** A delete that went through. `picturesKept`: the cached pictures of the deleted materials could not be forgotten, and why. */
export interface DeleteMaterialsResult {
  picturesKept?: string;
}

/** Bytes on disk in the data directory, by what they hold (Settings › Storage). */
export interface StorageUsage {
  /** Records, captured pages, PDFs and view files (materials/). */
  materials: number;
  /** Pictures cached for reading without the network (images/). */
  images: number;
  /** Figure crops of PDF text views and video storyboards (figures/). */
  figures: number;
  /** Sources, items, reading events, metadata overrides and agent sessions (quire.sqlite with its WAL files). */
  database: number;
  /** Downloaded audio/video files kept for offline playback (media/). */
  media?: number;
  /** Local speech-to-text model weights (models/). */
  models?: number;
}

export interface AgentTurnRecord {
  id: string;
  role: "user" | "agent";
  text: string;
  task?: AgentTask;
  /** User turns only. These selections are independent of the agent's retrieved sources. */
  referenceIds?: string[];
  tools?: { name: string; status: "done" | "failed"; summary?: string; count?: number }[];
  /** Agent turns: the material ids retrieved during that turn; citations outside this set are unverified. */
  sources?: string[];
  status?: "completed" | "failed" | "interrupted";
  at: string;
}

export interface AgentSessionSummary {
  id: string;
  title: string;
  context: AgentContext;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
}

export interface AgentSession extends AgentSessionSummary {
  threadId?: string;
  turns: AgentTurnRecord[];
}

export interface ReadApiM3 {
  /** Materials filtered and sorted for the Library; the plain listMaterials stays for the rest. */
  queryLibrary: (filter: LibraryFilter) => Promise<MaterialSummary[]>;
  /** Merges into the overrides: "" clears a field back to the extracted value; arrays replace. */
  updateMaterialMeta: (id: string, patch: MaterialMeta) => Promise<MaterialRecord>;
  /** Re-runs extraction on the stored capture (or the record) and replaces `extracted`; overrides stay. */
  refreshMetadata: (id: string) => Promise<MaterialRecord>;
  /** BibTeX entries for the given materials, from their effective metadata. */
  exportBibtex: (ids: string[]) => Promise<string>;
  listTags: () => Promise<TagCount[]>;
  updateMaterialsTags: (ids: string[], patch: { add?: string[]; remove?: string[] }) => Promise<number>;
  renameTag: (from: string, to: string) => Promise<number>;
  deleteTag: (tag: string) => Promise<number>;
  /** Removes the records, their bytes and the cached pictures no remaining material shows; items that pointed at them lose the link. */
  deleteMaterials: (ids: string[]) => Promise<DeleteMaterialsResult>;
  /** Keep an Inbox/Queue item in the library without reading it (materializes it, marks it kept). */
  keepItem: (id: string) => Promise<OpenUrlResult>;

  getSettings: () => Promise<Settings>;
  updateSettings: (patch: SettingsPatch) => Promise<Settings>;
  /** What the data directory holds, measured at each call. */
  storageUsage: () => Promise<StorageUsage>;

  listAgentSessions: () => Promise<AgentSessionSummary[]>;
  getAgentSession: (id: string) => Promise<AgentSession | undefined>;
  deleteAgentSession: (id: string) => Promise<void>;
  /** Fires after the engine appends a turn or deletes a session. */
  onAgentSessionsChanged: (listener: () => void) => () => void;
}

// ---------------------------------------------------------------------------
// Views: one material, several ways to read it (the arXiv HTML rendering and the PDF; a page and a file).
// ---------------------------------------------------------------------------

/**
 * "text" is the reflowed reading view of a PDF (SDT-lite): built locally from the PDF's own text,
 * never fetched. It exists only for materials that have a pdf view. "artifact" is an agent artifact
 * that is not a text document (HTML, SVG): it renders from its source, not through the reader.
 */
export type MaterialViewId = "web" | "pdf" | "markdown" | "text" | "artifact" | "transcript" | "shownotes";

/** A way to read the material. Only `ready` views have content stored; `available` ones are fetched on demand. */
export interface MaterialView {
  id: MaterialViewId;
  label: string;
  url: string;
  mediaType: string;
  status: "ready" | "available" | "failed";
  fetchedAt?: string;
  byteLength?: number;
  pdf?: PdfInfo;
  /** Why the last fetch failed, when status is "failed". */
  error?: string;
}

/**
 * One line of the reflowed text view mapped back to the PDF page it came from. `start`/`end`
 * are character offsets into the view's `plain` text; `rect` is in the same canonical page
 * space (0..1 of page width/height, top-left origin) that `pdf-regions:v1` locators use.
 */
export interface TextViewAnchor {
  page: number;
  rect: [x: number, y: number, w: number, h: number];
  start: number;
  end: number;
}

/** What the reflow decided about a PDF, for the Info panel and for the eval. */
export interface TextViewReport {
  pages: number;
  /** 1 for single-column pages; the most common column count otherwise. */
  columns: number;
  /** Lines dropped as repeated page furniture (running heads, footers, page numbers). */
  furnitureLines: number;
  headings: number;
  paragraphs: number;
  /** Regions rendered as images because they were not text (figures, tables, equations). */
  figures: number;
  /** Pages whose text layer was empty or unusable; their content is missing from the view. */
  degradedPages: number[];
  /** Present when a judge refined the rules: how many blocks it was asked about and how many it changed. */
  judged?: { provider: "jev"; asked: number; changed: number; error?: string };
}

/** The content of one view, in the same shape the readers already take. */
export interface MaterialViewContent {
  view: MaterialViewId;
  mediaType: string;
  pdf?: PdfInfo;
  reader?: MaterialRecord["reader"];
  markdown?: string;
  plain?: string;
  readingMinutes: number;
  quality: ContentNormalizationQuality;
  problems: NormalizationProblem[];
  /** text view only: line anchors back into the PDF, in `plain` order. */
  anchors?: TextViewAnchor[];
  /** transcript view only: paragraph anchors mapping `plain` character spans to `[startSec, endSec]` media timestamps. */
  timeAnchors?: TranscriptAnchor[];
  /** artifact view only: the artifact's type, source and revision, rendered in a sandbox (HTML) or as an image (SVG). */
  artifactBody?: { type: CanvasArtifactType; source: string; version: number };
  report?: TextViewReport;
}

export interface ReadApiViews {
  /** Fetches an `available` view (e.g. the arXiv PDF) and stores it; for "text" it builds the reflow from the stored PDF instead. */
  fetchMaterialView: (id: string, view: MaterialViewId) => Promise<OpenUrlResult>;
  /** Content of a ready view; undefined when the view is not stored. The primary view's content is also on the record itself. */
  getMaterialView: (id: string, view: MaterialViewId) => Promise<MaterialViewContent | undefined>;
  /** What an agent artifact showed at an earlier version; undefined when that version is not kept. */
  getArtifactVersion: (id: string, version: number) => Promise<MaterialViewContent | undefined>;
  /** Makes an earlier version of an agent artifact its newest (a new version with that content). */
  restoreArtifactVersion: (id: string, version: number) => Promise<MaterialRecord>;
  /** Makes a ready view the one the reader opens first. */
  setPrimaryView: (id: string, view: MaterialViewId) => Promise<MaterialRecord>;
  /** Restores a material's pre-agent extraction from `<id>.prev.json`. */
  revertMaterialExtraction: (id: string) => Promise<MaterialRecord>;
}

// ---------------------------------------------------------------------------
// Updates: GitHub Releases (alpha channel). Signed builds install in place; the others download the
// installer for this Mac into Downloads and open it.
// ---------------------------------------------------------------------------

export type UpdateState =
  | { phase: "idle"; current: string; checkedAt?: string }
  | { phase: "checking"; current: string }
  | { phase: "up-to-date"; current: string; checkedAt: string }
  /**
   * A newer release exists. `canInstall` is true when the running build can replace itself (signed macOS build);
   * `downloadUrl` is the release's installer for this platform and architecture, when it publishes one.
   */
  | { phase: "available"; current: string; latest: string; notes?: string; url: string; canInstall: boolean; downloadUrl?: string; checkedAt: string }
  | { phase: "downloading"; current: string; latest: string; percent: number }
  | { phase: "ready"; current: string; latest: string }
  /** The installer was saved (the manual path) at `path`; opening it is the next step. */
  | { phase: "saved"; current: string; latest: string; path: string }
  | { phase: "error"; current: string; message: string; checkedAt: string };

export interface ReadApiUpdates {
  getUpdateState: () => Promise<UpdateState>;
  checkForUpdates: () => Promise<UpdateState>;
  /** Downloads (when not yet) and restarts into the new version; rejects when the build cannot install itself. */
  installUpdate: () => Promise<void>;
  onUpdateState: (listener: (state: UpdateState) => void) => () => void;
  /** Saves this Mac's installer into Downloads with progress, then opens it; rejects when the release names none. */
  downloadUpdate: () => Promise<void>;
  /** Opens the saved installer again. */
  openDownloadedUpdate: () => Promise<void>;
  /** Opens the release page in the browser. */
  openReleasePage: () => Promise<void>;
  /** Exits the application cleanly (used by startup recovery dialogs). */
  quitApp?: () => Promise<void>;
}

// --- Rendering feedback: a reader reports that a page rendered badly; the report is a bundle in the eval corpus's own layout ---

/** What went wrong, in the reader's terms; the same vocabulary the automatic judge (eval/judge) uses for its findings. */
export type RenderingProblemKind =
  | "missing_content"   // body text, sections or the ending are missing
  | "extra_content"     // navigation, related posts, comments, share or subscribe blocks kept as body
  | "wrong_order"       // paragraphs or sections out of order
  | "code_or_math"      // code blocks or formulas broken
  | "tables"            // tables mangled or dropped
  | "images"            // figures missing, duplicated or wrong
  | "metadata"          // wrong or missing title, author or date
  | "layout"            // headings, lists, quotes or footnotes wrong
  | "other";

export const RENDERING_PROBLEM_KINDS: readonly RenderingProblemKind[] = ["missing_content", "extra_content", "wrong_order", "code_or_math", "tables", "images", "metadata", "layout", "other"];

export interface RenderingFeedbackDraft {
  materialId: string;
  /** The view the reader was looking at when it went wrong. */
  view: MaterialViewId;
  kinds: RenderingProblemKind[];
  /** Free text, may be empty. */
  note: string;
  /** Put the saved original page (the capture, or the PDF itself) into the bundle so the problem can be reproduced; requires `record.capture` or a stored PDF. */
  includeCapture: boolean;
  /** Where the reader is: the reading viewport in window CSS pixels (for the screenshot of what they see) and the scroll position (0–1). */
  viewport?: { x: number; y: number; width: number; height: number; scrollFraction: number };
  /** A passage the reader selected to point at the problem ("Report" in the selection toolbar): the quote with its context and its box in window CSS pixels. */
  selection?: { quote: string; prefix: string; suffix: string; rect: { x: number; y: number; width: number; height: number } };
}

/** What a one-step report produced, besides the record: everything the reader needs to finish filing it. */
export interface RenderingFeedbackPackage {
  /** `<userData>/feedback/<id>/quire-report-<slug>-<id>.zip`: the whole bundle, ready to drag into the issue (kept under GitHub's 25 MB attachment limit). */
  zipPath: string;
  zipBytes: number;
  /** The screenshots in the bundle, relative to the bundle directory (screenshots/…png|jpg). */
  screenshots: string[];
  /** The side-by-side image (reader at the reader's position or selection | original page at the same text) that was put on the clipboard; relative path. */
  composite?: string;
  /** Whether the issue page was opened, the zip revealed in Finder, and the composite copied to the clipboard. */
  issueOpened: boolean;
  revealed: boolean;
  copiedToClipboard: boolean;
  /** Capture steps that failed but did not stop the report (e.g. the original page never finished loading); shown to the reader. */
  warnings: string[];
}

export interface RenderingFeedback {
  id: string;
  createdAt: string;
  materialId: string;
  url: string;
  title: string;
  view: MaterialViewId;
  kinds: RenderingProblemKind[];
  note: string;
  /** Versions the report was made with: the app, and the normalize package that extracted the page. */
  app: { version: string; platform: string; normalize: string };
  quality: ContentNormalizationQuality;
  problems: NormalizationProblem[];
  /** The text view's report when the report is about the text view. */
  report?: TextViewReport;
  capture: { included: boolean; byteLength?: number; mediaType?: string };
  /**
   * Where the bundle lives: `<userData>/feedback/<id>/` holding report.json (this record), meta.json and
   * page.html.gz in the eval corpus entry layout (when the capture is included), and extracted.md.
   * `pnpm --filter @read/eval import-feedback <dir>` turns it into a corpus case.
   */
  bundleDir: string;
  /** The GitHub issue the reader filed for it, once they pasted it back. */
  issueUrl?: string;
  /** Present for reports made with feedbackSubmit (the one-step flow). */
  package?: RenderingFeedbackPackage;
  /** The selection the report points at, when there was one. */
  selection?: { quote: string; prefix: string; suffix: string };
  /** Where the reader was (0–1) and with which reading settings, so the screenshot can be reproduced. */
  readerState?: { scrollFraction: number; prefs: Record<string, unknown> };
}

export interface ReadApiFeedback {
  /**
   * The one-step report: writes the bundle (snapshot, extraction, screenshots of the reader and of the
   * original page, context), zips it, opens the prefilled GitHub issue, reveals the zip in Finder and
   * copies the side-by-side screenshot to the clipboard. Nothing is uploaded by the app. `prefs` are the
   * reader's current reading settings (recorded, and used for the full-article screenshot).
   */
  feedbackSubmit: (draft: RenderingFeedbackDraft & { prefs: Record<string, unknown> }) => Promise<RenderingFeedback>;
  /** Reports the progress of a running feedbackSubmit ("Capturing the page…", "Packaging…"). */
  onFeedbackProgress: (listener: (progress: { id: string; step: "capturing" | "rendering-original" | "packaging" | "opening"; message: string }) => void) => () => void;
  /** Copies the report's side-by-side screenshot to the clipboard again. */
  feedbackCopyScreenshot: (id: string) => Promise<void>;
  /** Writes the bundle and the record; nothing leaves the machine. */
  feedbackCreate: (draft: RenderingFeedbackDraft) => Promise<RenderingFeedback>;
  feedbackList: () => Promise<RenderingFeedback[]>;
  feedbackDelete: (id: string) => Promise<void>;
  /** Opens a new GitHub issue in the browser, prefilled from the record (the capture is never put in the URL; the reader attaches the bundle by hand). */
  feedbackOpenIssue: (id: string) => Promise<void>;
  feedbackSetIssueUrl: (id: string, issueUrl: string) => Promise<RenderingFeedback>;
  /** Reveals the bundle directory in Finder so it can be attached to the issue. */
  feedbackReveal: (id: string) => Promise<void>;
  onFeedbackChanged: (listener: () => void) => () => void;
}

// ---------------------------------------------------------------------------
// Quire account and newsletter mail (docs/design/accounts-and-email.md)
// ---------------------------------------------------------------------------

export type {
  AddressesResponse,
  AddressRecord,
  AddressLimits,
  AddressUsage,
  DeviceRecord,
  SenderRecord,
  UnsubscribeResponse,
} from "@read/protocol";
import type { AddressesResponse, DeviceRecord, SenderRecord, UnsubscribeResponse } from "@read/protocol";

export interface AccountUser {
  id: string;
  githubLogin: string;
  avatarUrl?: string | null;
  email?: string | null;
  plan: string;
  createdAt: string;
  deleteRequestedAt?: string | null;
  mailEnabled: boolean;
}

export interface AccountStatus {
  signedIn: boolean;
  user?: AccountUser;
  deviceId?: string;
  /** A browser sign-in is under way (the callback has not come back yet). */
  signingIn: boolean;
  /** Why the last sign-in failed, or why this Mac was signed out. */
  lastError?: string;
}

export interface MailPullReport {
  skipped: boolean;
  fetched: number;
  added: number;
  failed: number;
}

/** What account and mail calls reject with: the server's error code and sentence. */
export interface AccountErrorInfo {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ReadApiAccount {
  accountStatus: () => Promise<AccountStatus>;
  /** Re-reads the profile from the server (mail enabled, pending deletion). */
  accountRefresh: () => Promise<AccountStatus>;
  /** Opens GitHub in the browser; completion arrives through onAccountChanged. */
  accountSignIn: () => Promise<void>;
  accountCancelSignIn: () => Promise<void>;
  accountSignOut: () => Promise<void>;
  /** Starts the 7-day deletion grace period and signs every device out. */
  accountDelete: () => Promise<void>;
  accountDevices: () => Promise<{ devices: DeviceRecord[] }>;
  accountRemoveDevice: (id: string) => Promise<void>;
  mailAddresses: () => Promise<AddressesResponse>;
  mailEnable: () => Promise<AddressesResponse>;
  mailCreateAlias: (tag: string, label?: string) => Promise<AddressesResponse>;
  mailDisableAddress: (id: string) => Promise<AddressesResponse>;
  mailRotatePrimary: () => Promise<AddressesResponse>;
  mailSetAliasPolicy: (acceptOnlyRegistered: boolean) => Promise<AddressesResponse>;
  mailSyncNow: () => Promise<MailPullReport>;
  /** The server's record for an `email` source (unsubscribe options, blocked state). */
  mailSenderForSource: (sourceId: string) => Promise<SenderRecord>;
  mailBlockSender: (sourceId: string, blocked: boolean) => Promise<SenderRecord>;
  /** One-click when the sender supports it; otherwise its unsubscribe page opens in the browser. */
  mailUnsubscribe: (sourceId: string) => Promise<UnsubscribeResponse>;
  onAccountChanged: (listener: (status: AccountStatus) => void) => () => void;
}
