import {
  Children,
  createContext,
  Fragment,
  memo,
  type ReactNode,
  startTransition,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { safeExternalUrl } from "./external-url";
import { MathFormula } from "./MathFormula";
import type {
  ReaderDocumentV2,
  ReaderV2Algorithm,
  ReaderV2CalloutKind,
  ReaderV2DescriptionDetails,
  ReaderV2DescriptionTerm,
  ReaderV2FlowNode,
  ReaderV2FootnoteDefinition,
  ReaderV2FootnoteReference,
  ReaderV2PhrasingNode,
  ReaderV2Table,
  ReaderV2TableCell,
  ReaderV2TableRow,
  ReaderV2TableSection,
} from "./model";
import { resolveReaderDocument } from "./registry";
import { RichCodeBlock } from "./RichCodeBlock";

export type ReaderFallback = {
  content: string;
  format: "gfm" | "plain";
};

export type ReaderDocumentSurfaceProps = {
  /** Mount the whole document on frame 1 instead of progressive chunked rendering. */
  eager?: boolean;
  fallbackLabel?: string;
  fallback: ReaderFallback;
  /**
   * Schemes the host serves its own copies of images on (a custom protocol such as `quire-image:`),
   * accepted from `imageSourceFor` and the resolvers beside base64 data: and blob: URLs. A URL is
   * far lighter to hold than the image's bytes as a data: string. Never a network scheme. Must be
   * stable (module-level), as it is part of the surface's host policy.
   */
  hostImageSchemes?: readonly string[];
  imageSourceFor?: (sourceUrl: string) => string | undefined;
  /** Omit a plain leading H1 when the host has already rendered the same document title. */
  omitLeadingTitle?: string;
  /** Called once when progressive chunked rendering finishes mounting all top-level items. */
  onContentComplete?: () => void;
  onOpenLink?: (url: string) => void;
  payload: unknown;
  /**
   * The host's say over a run of document text (never code): it may return inline elements in its
   * place, as the desktop app turns an artifact's `[material-id]` citations into numbered references.
   * Must be stable (useCallback or module-level), as it is part of the surface's host policy.
   */
  renderText?: (value: string) => ReactNode;
  resolveImageSource?: (
    sourceUrl: string,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  resolveRemoteImageSource?: (
    sourceUrl: string,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  schema: string;
  showFallbackNotice?: boolean;
};

type ReaderImageBudget = {
  acceptedSources: Map<string, string>;
  retainedCharacters: number;
  requestedUrls: Set<string>;
};

type ReaderHostPolicy = Pick<
  ReaderDocumentSurfaceProps,
  | "hostImageSchemes"
  | "imageSourceFor"
  | "onOpenLink"
  | "renderText"
  | "resolveImageSource"
  | "resolveRemoteImageSource"
> & { imageBudget?: ReaderImageBudget };

const ReaderHostPolicyContext = createContext<ReaderHostPolicy>({});

const MAX_IMAGE_CACHE_ENTRIES = 64;
const MAX_IMAGE_CACHE_CHARACTERS = 32_000_000;
const MAX_OWNED_IMAGE_SOURCE_CHARACTERS = 12_000_000;
const MAX_HOST_IMAGE_URL_CHARACTERS = 2_048;
const HOST_IMAGE_SCHEME = /^[a-z][a-z\d+.-]*:$/;
/** Schemes that would reach the network or the file system, or that the data:/blob: rules already cover. */
const NON_HOST_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:", "data:", "blob:", "javascript:"]);
// Images come from the host's local cache (its own image URLs, or data URLs), so a long, picture-heavy article may
// ask for all of them. Hosts (and tests) may lower these.
export const readerImageLimits = { maxRequestsPerSurface: 400, maxPendingRequests: 400 };
const MAX_RETAINED_IMAGE_CHARACTERS_PER_SURFACE = 24_000_000;
const MAX_CONCURRENT_IMAGE_REQUESTS = 6;
const IMAGE_REQUEST_TIMEOUT_MS = 15_000;
type ImageResolver = NonNullable<
  ReaderDocumentSurfaceProps["resolveImageSource"]
>;
const imageCaches = new WeakMap<ImageResolver, Map<string, string>>();
type InFlightImageResolution = {
  consumers: number;
  controller: AbortController;
  promise: Promise<string | undefined>;
};
const inFlightImageResolutions = new WeakMap<
  ImageResolver,
  Map<string, InFlightImageResolution>
>();
type QueuedImageRequest = {
  run: () => void;
};
const queuedImageRequests: QueuedImageRequest[] = [];
let activeImageRequests = 0;
let imageRequestPumpScheduled = false;

/** A misconfigured scheme list is an error, not a policy that quietly lets the network in. */
function assertHostImageSchemes(schemes: readonly string[] | undefined) {
  for (const scheme of schemes ?? []) {
    if (!HOST_IMAGE_SCHEME.test(scheme) || NON_HOST_SCHEMES.has(scheme)) {
      throw new Error(
        `${scheme} is not a host image scheme: name the host's own protocol with its colon, like "quire-image:".`,
      );
    }
  }
}

function isHostImageSource(source: string, schemes: readonly string[] | undefined) {
  if (!schemes?.length || source.length > MAX_HOST_IMAGE_URL_CHARACTERS) return false;
  const colon = source.indexOf(":");
  return colon > 0 && schemes.includes(source.slice(0, colon + 1).toLowerCase());
}

function ownedImageSource(
  source: string | undefined,
  hostSchemes: readonly string[] | undefined,
) {
  if (!source) return undefined;
  if (source.startsWith("blob:")) return source;
  if (isHostImageSource(source, hostSchemes)) return source;
  if (source.length > MAX_OWNED_IMAGE_SOURCE_CHARACTERS) return undefined;
  // The host caches SVG figures too; an SVG shown through <img> runs no script and loads nothing.
  if (
    /^data:image\/(?:avif|gif|jpeg|png|svg\+xml|webp);base64,[a-z\d+/=\s]+$/i.test(
      source,
    )
  ) {
    return source;
  }
  return undefined;
}

function cacheFor(resolver: ImageResolver) {
  let cache = imageCaches.get(resolver);
  if (!cache) {
    cache = new Map();
    imageCaches.set(resolver, cache);
  }
  return cache;
}

function cacheImageSource(
  resolver: ImageResolver,
  sourceUrl: string,
  resolvedSource: string,
) {
  const cache = cacheFor(resolver);
  cache.delete(sourceUrl);
  cache.set(sourceUrl, resolvedSource);
  let cachedCharacters = Array.from(cache.values()).reduce(
    (total, source) => total + source.length,
    0,
  );
  while (
    cache.size > MAX_IMAGE_CACHE_ENTRIES ||
    cachedCharacters > MAX_IMAGE_CACHE_CHARACTERS
  ) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cachedCharacters -= cache.get(oldest)?.length ?? 0;
    cache.delete(oldest);
  }
}

function reserveImageRequest(
  budget: ReaderImageBudget | undefined,
  sourceUrl: string,
) {
  if (!budget || budget.requestedUrls.has(sourceUrl)) return true;
  if (budget.requestedUrls.size >= readerImageLimits.maxRequestsPerSurface) return false;
  budget.requestedUrls.add(sourceUrl);
  return true;
}

function retainImageSource(
  budget: ReaderImageBudget | undefined,
  sourceUrl: string,
  source: string,
) {
  if (!budget) return true;
  const retained = budget.acceptedSources.get(sourceUrl);
  if (retained === source) return true;
  const nextCharacters =
    budget.retainedCharacters - (retained?.length ?? 0) + source.length;
  if (nextCharacters > MAX_RETAINED_IMAGE_CHARACTERS_PER_SURFACE) return false;
  budget.acceptedSources.set(sourceUrl, source);
  budget.retainedCharacters = nextCharacters;
  return true;
}

function pumpImageRequests() {
  while (
    activeImageRequests < MAX_CONCURRENT_IMAGE_REQUESTS &&
    queuedImageRequests.length > 0
  ) {
    const request = queuedImageRequests.shift();
    request?.run();
  }
}

function scheduleImageRequestPump() {
  if (imageRequestPumpScheduled) return;
  imageRequestPumpScheduled = true;
  queueMicrotask(() => {
    imageRequestPumpScheduled = false;
    pumpImageRequests();
  });
}

function enqueueImageRequest(
  signal: AbortSignal,
  request: () => Promise<string | undefined>,
  onTimeout: () => void,
) {
  if (signal.aborted) {
    return Promise.reject(new Error("READER_IMAGE_REQUEST_ABORTED"));
  }
  if (
    activeImageRequests + queuedImageRequests.length >=
    readerImageLimits.maxPendingRequests
  ) {
    return Promise.reject(new Error("READER_IMAGE_QUEUE_FULL"));
  }

  return new Promise<string | undefined>((resolve, reject) => {
    let state: "queued" | "running" | "settled" = "queued";
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const queuedRequest: QueuedImageRequest = {
      run() {
        if (state !== "queued") return;
        state = "running";
        activeImageRequests += 1;
        if (signal.aborted) {
          settle({
            error: new Error("READER_IMAGE_REQUEST_ABORTED"),
            status: "rejected",
          });
          return;
        }
        timeout = setTimeout(() => {
          settle({
            error: new Error("READER_IMAGE_REQUEST_TIMED_OUT"),
            status: "rejected",
          });
          onTimeout();
        }, IMAGE_REQUEST_TIMEOUT_MS);
        let requestPromise: Promise<string | undefined>;
        try {
          requestPromise = request();
        } catch (error) {
          settle({ error, status: "rejected" });
          return;
        }
        void requestPromise.then(
          (value) => settle({ status: "resolved", value }),
          (error: unknown) => settle({ error, status: "rejected" }),
        );
      },
    };

    function removeQueuedRequest() {
      const index = queuedImageRequests.indexOf(queuedRequest);
      if (index >= 0) queuedImageRequests.splice(index, 1);
    }

    function settle(
      outcome:
        | { status: "resolved"; value: string | undefined }
        | { error: unknown; status: "rejected" },
    ) {
      if (state === "settled") return;
      const wasRunning = state === "running";
      if (state === "queued") removeQueuedRequest();
      state = "settled";
      if (timeout !== undefined) clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      if (wasRunning) activeImageRequests -= 1;
      if (outcome.status === "resolved") resolve(outcome.value);
      else reject(outcome.error);
      scheduleImageRequestPump();
    }

    function abort() {
      settle({
        error: new Error("READER_IMAGE_REQUEST_ABORTED"),
        status: "rejected",
      });
    }

    signal.addEventListener("abort", abort, { once: true });
    queuedImageRequests.push(queuedRequest);
    pumpImageRequests();
  });
}

function acquireImageResolution(
  resolver: ImageResolver,
  sourceUrl: string,
  hostSchemes: readonly string[] | undefined,
) {
  let resolutions = inFlightImageResolutions.get(resolver);
  if (!resolutions) {
    resolutions = new Map();
    inFlightImageResolutions.set(resolver, resolutions);
  }
  let resolution = resolutions.get(sourceUrl);
  if (!resolution) {
    const controller = new AbortController();
    const nextResolution = {
      consumers: 0,
      controller,
      promise: Promise.resolve(undefined) as Promise<string | undefined>,
    } satisfies InFlightImageResolution;
    nextResolution.promise = enqueueImageRequest(
      controller.signal,
      () => resolver(sourceUrl, controller.signal),
      () => controller.abort(),
    )
      .then((result) => {
        return ownedImageSource(result, hostSchemes);
      })
      .finally(() => {
        if (resolutions?.get(sourceUrl) === nextResolution) {
          resolutions.delete(sourceUrl);
        }
      });
    resolution = nextResolution;
    resolutions.set(sourceUrl, resolution);
  }
  resolution.consumers += 1;
  let released = false;
  return {
    promise: resolution.promise,
    release() {
      if (released) return;
      released = true;
      resolution.consumers -= 1;
      if (resolution.consumers === 0) {
        resolution.controller.abort();
        if (resolutions?.get(sourceUrl) === resolution) {
          resolutions.delete(sourceUrl);
        }
      }
    },
  };
}

function HostLink({
  children,
  targetAnchor,
  title,
  url,
}: {
  children: ReactNode;
  targetAnchor?: string | null;
  title?: string;
  url: string;
}) {
  const { onOpenLink } = useContext(ReaderHostPolicyContext);
  const footnoteIndex = useContext(FootnoteIndexContext);
  if (targetAnchor) {
    const targetId = readerAnchorId(footnoteIndex.namespace, targetAnchor);
    return (
      <a
        className="reader-document-link"
        data-reader-link-anchor={targetAnchor}
        href={`#${targetId}`}
        title={title}
      >
        {children}
      </a>
    );
  }
  const externalUrl = safeExternalUrl(url);

  if (!externalUrl) {
    return <span data-reader-link="blocked">{children}</span>;
  }

  return (
    <a
      className="reader-document-link"
      data-reader-link={externalUrl}
      href={externalUrl}
      onClick={(event) => {
        if (
          !onOpenLink ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        event.preventDefault();
        onOpenLink(externalUrl);
      }}
      rel="noreferrer"
      target="_blank"
      title={title}
    >
      {children}
    </a>
  );
}

function inferUnmeasuredDataSvgMaxWidth(
  resolvedSource: string | undefined,
): number | undefined {
  if (
    !resolvedSource ||
    !resolvedSource.toLowerCase().startsWith("data:image/svg+xml;base64,")
  ) {
    return undefined;
  }
  const comma = resolvedSource.indexOf(",");
  if (comma < 0) return undefined;
  let svgText: string;
  try {
    const cleanB64 = resolvedSource.slice(comma + 1).replace(/\s+/gu, "");
    if (cleanB64.length > 256 * 1024) return undefined;
    svgText = atob(cleanB64);
  } catch {
    return undefined;
  }
  const openTagMatch = /<svg\b([^>]*)>/iu.exec(svgText);
  if (!openTagMatch) return undefined;
  const attrs = openTagMatch[1] ?? "";
  // If <svg> itself declares a fixed non-percentage width, the browser already has an intrinsic width.
  if (
    /\bwidth\s*=\s*["']\s*\d+(?:\.\d+)?(?:px|pt|rem|em|ex|ch)?\s*["']/iu.test(
      attrs,
    )
  ) {
    return undefined;
  }
  const vbMatch =
    /\bviewBox\s*=\s*["']\s*-?\d+(?:\.\d+)?(?:[\s,]+)-?\d+(?:\.\d+)?(?:[\s,]+)(\d+(?:\.\d+)?)(?:[\s,]+)(\d+(?:\.\d+)?)\s*["']/iu.exec(
      attrs,
    );
  if (!vbMatch) return undefined;
  const vbW = Number.parseFloat(vbMatch[1]!);
  const vbH = Number.parseFloat(vbMatch[2]!);
  if (!(vbW > 0 && vbH > 0)) return undefined;

  const hasDiagramText = /<(?:text|foreignObject)\b/iu.test(svgText);
  if (hasDiagramText) {
    // Labelled diagrams keep full column width unless their own viewBox is already small (<= 320px).
    return vbW <= 320 ? Math.max(1, Math.round(vbW)) : undefined;
  }
  // Unmeasured, textless `viewBox`-only vector glyphs/logos otherwise hit CSS 2.1's 150px fallback height.
  const scaledAt64Height = Math.round(64 * (vbW / vbH));
  return Math.max(1, Math.min(Math.round(vbW), 240, scaledAt64Height));
}

function HostImage({
  alt,
  dpr,
  sourceUrl,
  title,
  width,
  height,
  maxDisplayWidth,
}: {
  alt: string;
  dpr?: number;
  sourceUrl: string;
  title?: string;
  width?: number;
  height?: number;
  maxDisplayWidth?: number;
}) {
  const {
    hostImageSchemes,
    imageBudget,
    imageSourceFor,
    resolveImageSource,
    resolveRemoteImageSource,
  } = useContext(ReaderHostPolicyContext);
  const [remoteRequest, setRemoteRequest] = useState({
    attempt: 0,
    generation: imageBudget,
    sourceUrl,
  });
  const automaticRemoteAttempt = resolveRemoteImageSource ? 1 : 0;
  const remoteAttempt =
    remoteRequest.generation === imageBudget &&
    remoteRequest.sourceUrl === sourceUrl
      ? Math.max(remoteRequest.attempt, automaticRemoteAttempt)
      : automaticRemoteAttempt;
  const activeResolver =
    remoteAttempt > 0 && resolveRemoteImageSource
      ? resolveRemoteImageSource
      : resolveImageSource;
  let synchronousCandidate: string | undefined;
  try {
    synchronousCandidate = ownedImageSource(
      imageSourceFor?.(sourceUrl),
      hostImageSchemes,
    );
  } catch {
    synchronousCandidate = undefined;
  }
  const synchronousSource =
    synchronousCandidate &&
    retainImageSource(imageBudget, sourceUrl, synchronousCandidate)
      ? synchronousCandidate
      : undefined;

  const cachedCandidate = activeResolver
    ? cacheFor(activeResolver).get(sourceUrl)
    : undefined;
  const cachedSource =
    cachedCandidate &&
    retainImageSource(imageBudget, sourceUrl, cachedCandidate)
      ? cachedCandidate
      : undefined;
  const [resolution, setResolution] = useState<{
    resolver?: ReaderDocumentSurfaceProps["resolveImageSource"];
    source?: string;
    sourceUrl: string;
    status: "loading" | "resolved" | "unresolved";
  }>(() => ({
    resolver: activeResolver,
    sourceUrl,
    status: activeResolver ? "loading" : "unresolved",
  }));
  const [naturalDprCap, setNaturalDprCap] = useState<{
    cap: number;
    src: string;
  } | null>(null);
  const asynchronousSource =
    resolution.resolver === activeResolver && resolution.sourceUrl === sourceUrl
      ? resolution.source
      : undefined;
  const resolvedSource =
    synchronousSource ?? cachedSource ?? asynchronousSource;
  const imageMeaning =
    Array.from(new Set([alt.trim(), title?.trim() ?? ""].filter(Boolean))).join(
      " — ",
    ) || "untitled image";

  useEffect(() => {
    if (synchronousSource || cachedSource || !activeResolver) return;
    if (!reserveImageRequest(imageBudget, sourceUrl)) {
      setResolution({
        resolver: activeResolver,
        sourceUrl,
        status: "unresolved",
      });
      return;
    }
    const request = acquireImageResolution(
      activeResolver,
      sourceUrl,
      hostImageSchemes,
    );
    let subscribed = true;
    setResolution({ resolver: activeResolver, sourceUrl, status: "loading" });
    void request.promise
      .then((safeResult) => {
        if (!subscribed) return;
        if (
          !safeResult ||
          !retainImageSource(imageBudget, sourceUrl, safeResult)
        ) {
          setResolution({
            resolver: activeResolver,
            sourceUrl,
            status: "unresolved",
          });
          return;
        }
        cacheImageSource(activeResolver, sourceUrl, safeResult);
        setResolution({
          resolver: activeResolver,
          source: safeResult,
          sourceUrl,
          status: "resolved",
        });
      })
      .catch(() => {
        if (subscribed) {
          setResolution({
            resolver: activeResolver,
            sourceUrl,
            status: "unresolved",
          });
        }
      });
    return () => {
      subscribed = false;
      request.release();
    };
  }, [
    activeResolver,
    cachedSource,
    hostImageSchemes,
    imageBudget,
    remoteAttempt,
    sourceUrl,
    synchronousSource,
  ]);

  if (!resolvedSource) {
    const status =
      activeResolver &&
      (resolution.resolver !== activeResolver ||
        resolution.sourceUrl !== sourceUrl ||
        resolution.status === "loading")
        ? "loading"
        : "unresolved";
    return (
      <span
        aria-busy={status === "loading" ? "true" : undefined}
        data-reader-image={status}
        title={title}
      >
        <span aria-label={imageMeaning} role="img">
          {alt ||
            (status === "loading" ? "Loading image" : "Image unavailable")}
        </span>
        {status === "unresolved" && resolveRemoteImageSource ? (
          <button
            aria-label={`${remoteAttempt > 0 ? "Retry remote image" : "Load remote image"}: ${imageMeaning}`}
            data-reader-load-remote-image=""
            onClick={() =>
              setRemoteRequest({
                attempt: remoteAttempt + 1,
                generation: imageBudget,
                sourceUrl,
              })
            }
            title="Connects to the source once, then pins the image to this article version."
            type="button"
          >
            {remoteAttempt > 0 ? "Retry remote image" : "Load remote image"}
          </button>
        ) : null}
      </span>
    );
  }

  const activeDpr =
    dpr !== undefined && Number.isFinite(dpr) && dpr > 1 && dpr <= 8
      ? dpr
      : undefined;
  const resolvedDprCap =
    resolvedSource && naturalDprCap?.src === resolvedSource
      ? naturalDprCap.cap
      : undefined;
  const svgFallbackCap =
    maxDisplayWidth === undefined && width === undefined
      ? inferUnmeasuredDataSvgMaxWidth(resolvedSource)
      : undefined;
  const effectiveMaxWidth =
    maxDisplayWidth ?? width ?? svgFallbackCap ?? resolvedDprCap;

  return (
    <img
      alt={alt}
      data-reader-image="resolved"
      decoding="async"
      {...(width !== undefined && height !== undefined ? { width, height } : {})}
      loading="lazy"
      onLoad={
        maxDisplayWidth === undefined &&
        width === undefined &&
        activeDpr !== undefined
          ? (event) => {
              const nw = event.currentTarget.naturalWidth;
              if (nw > 0 && resolvedSource) {
                setNaturalDprCap({
                  cap: Math.max(1, Math.round(nw / activeDpr)),
                  src: resolvedSource,
                });
              }
            }
          : undefined
      }
      referrerPolicy="no-referrer"
      src={resolvedSource}
      style={
        effectiveMaxWidth !== undefined
          ? { maxWidth: `min(100%, ${effectiveMaxWidth}px)` }
          : undefined
      }
      title={title}
    />
  );
}

function compactAccessibleMeaning(value: string) {
  return value.replace(/\s+/g, " ").trim().slice(0, 180);
}

function tableRegionName(meaning: string) {
  const compactMeaning = compactAccessibleMeaning(meaning);
  return compactMeaning
    ? `Scrollable table: ${compactMeaning}`
    : "Scrollable table";
}

/** A run of document text, through the host's `renderText` when it has one. */
function HostText({ value }: { value: string }): ReactNode {
  const { renderText } = useContext(ReaderHostPolicyContext);
  return renderText ? renderText(value) : value;
}

type ReaderV2RenderableNode = ReaderV2FlowNode | ReaderV2PhrasingNode;

const CALLOUT_LABELS: Record<ReaderV2CalloutKind, string> = { note: "Note", tip: "Tip", important: "Important", "key-point": "Key point", warning: "Warning", caution: "Caution" };
const CALLOUT_MARKER = /^\[!(note|tip|important|warning|caution)\][ \t]*/i;
const LABEL_COLON = /^\s*[:：]\s*/u;

/** The phrasing after a lead-in that only repeats the callout's label ("Warning: …", web.dev's bold "Key point:"); undefined when there is none. */
function phrasingAfterLabel(phrasing: readonly ReaderV2PhrasingNode[], label: string): ReaderV2PhrasingNode[] | undefined {
  const [lead, ...rest] = phrasing;
  const name = label.toLowerCase();
  if (lead?.type === "text") {
    const value = lead.value.trimStart();
    const after = value.slice(label.length);
    return value.toLowerCase().startsWith(name) && LABEL_COLON.test(after) ? [{ ...lead, value: after.replace(LABEL_COLON, "") }, ...rest] : undefined;
  }
  if (lead?.type !== "strong" && lead?.type !== "emphasis") return undefined;
  const leadText = readerV2PhrasingText(lead.children).trim().toLowerCase();
  const [next, ...following] = rest;
  // The colon is inside the bold label ("Key point:") or just after it ("Note: …").
  if (leadText.replace(/\s*[:：]$/u, "") === name && leadText !== name) return next?.type === "text" ? [{ ...next, value: next.value.trimStart() }, ...following] : rest;
  if (leadText === name && next?.type === "text" && LABEL_COLON.test(next.value)) return [{ ...next, value: next.value.replace(LABEL_COLON, "") }, ...following];
  return undefined;
}

/** A callout the source drew as one (an aside, an admonition): titled by its kind, without a lead-in that repeats it. */
function declaredCallout(node: Extract<ReaderV2FlowNode, { type: "blockquote" }>, kind: ReaderV2CalloutKind) {
  const title = CALLOUT_LABELS[kind];
  const [first, ...rest] = node.children;
  if (first?.type !== "paragraph") return { kind, title, children: node.children };
  const phrasing = phrasingAfterLabel(first.children, title)?.filter((child) => child.type !== "text" || child.value !== "");
  if (!phrasing) return { kind, title, children: node.children };
  return { kind, title, children: phrasing.length > 0 ? [{ ...first, children: phrasing }, ...rest] : rest };
}

/**
 * A callout: a blockquote the source marked as one, or a GitHub alert (`> [!NOTE]`, `[!TIP]`,
 * `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`). Gives its kind, its title (for an alert, the rest
 * of the marker's line when more follows, else the kind's label) and its body. Undefined for an
 * ordinary blockquote.
 */
export function readerV2Callout(node: Extract<ReaderV2FlowNode, { type: "blockquote" }>): { kind: ReaderV2CalloutKind; title: string; children: ReaderV2FlowNode[] } | undefined {
  if (node.callout) return declaredCallout(node, node.callout);
  const [first, ...rest] = node.children;
  if (first?.type !== "paragraph") return undefined;
  const [lead, ...phrasing] = first.children;
  if (lead?.type !== "text") return undefined;
  const marker = CALLOUT_MARKER.exec(lead.value);
  if (!marker) return undefined;
  const kind = marker[1]!.toLowerCase() as ReaderV2CalloutKind;
  const after = lead.value.slice(marker[0].length);
  const newline = after.indexOf("\n");
  // The marker's own line is the title when the body goes on below it; a one-line callout is all body.
  let line = newline >= 0 ? after.slice(0, newline) : after;
  let body: ReaderV2PhrasingNode[];
  if (newline >= 0) body = [{ ...lead, value: after.slice(newline + 1) }, ...phrasing];
  else if (phrasing[0]?.type === "break") body = phrasing.slice(1);
  else if (phrasing.length === 0 && rest.length > 0) body = [];
  else { body = [{ ...lead, value: after }, ...phrasing]; line = ""; }
  body = body.filter((child) => child.type !== "text" || child.value !== "");
  const title = line.trim() || CALLOUT_LABELS[kind];
  return { kind, title, children: body.length > 0 ? [{ ...first, children: body }, ...rest] : rest };
}

type FootnoteIndex = {
  definitions: ReaderV2FootnoteDefinition[];
  namespace: string;
  referenceIds: Map<string, string[]>;
  referenceNodeIds: WeakMap<ReaderV2FootnoteReference, string>;
};

const FootnoteIndexContext = createContext<FootnoteIndex>({
  definitions: [],
  namespace: "reader",
  referenceIds: new Map(),
  referenceNodeIds: new WeakMap(),
});

function utf8DomIdentifier(identifier: string) {
  let wellFormedIdentifier = "";
  for (let index = 0; index < identifier.length; index += 1) {
    const codeUnit = identifier.charCodeAt(index);
    if (codeUnit === 0x7e) {
      wellFormedIdentifier += "~007e";
      continue;
    }
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = identifier.charCodeAt(index + 1);
      if (nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff) {
        wellFormedIdentifier += identifier[index] + identifier[index + 1];
        index += 1;
      } else {
        wellFormedIdentifier += `~${codeUnit.toString(16)}`;
      }
      continue;
    }
    if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      wellFormedIdentifier += `~${codeUnit.toString(16)}`;
      continue;
    }
    wellFormedIdentifier += identifier[index];
  }
  return Array.from(new TextEncoder().encode(wellFormedIdentifier), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function footnoteDefinitionId(index: FootnoteIndex, identifier: string) {
  return `${index.namespace}-footnote-u${utf8DomIdentifier(identifier)}`;
}

function readerAnchorId(namespace: string, anchor: string) {
  return `${namespace}-anchor-u${utf8DomIdentifier(anchor)}`;
}

function readerAnchorProps(namespace: string, anchor?: string | null) {
  return anchor
    ? { "data-reader-anchor": anchor, id: readerAnchorId(namespace, anchor) }
    : {};
}

function footnoteIndexFor(
  document: ReaderDocumentV2,
  namespace: string,
): FootnoteIndex {
  const definitions: ReaderV2FootnoteDefinition[] = [];
  const referenceIds = new Map<string, string[]>();
  const referenceNodeIds = new WeakMap<ReaderV2FootnoteReference, string>();

  function visitPhrasing(nodes: readonly ReaderV2PhrasingNode[]) {
    for (const node of nodes) {
      if (node.type === "footnoteReference") {
        const references = referenceIds.get(node.identifier) ?? [];
        const referenceId = `${namespace}-footnote-ref-u${utf8DomIdentifier(node.identifier)}-${references.length + 1}`;
        references.push(referenceId);
        referenceIds.set(node.identifier, references);
        referenceNodeIds.set(node, referenceId);
      } else if ("children" in node) {
        visitPhrasing(node.children);
      }
    }
  }

  function visitFlow(nodes: readonly ReaderV2FlowNode[]) {
    for (const node of nodes) {
      switch (node.type) {
        case "heading":
        case "paragraph":
          visitPhrasing(node.children);
          break;
        case "figure":
          visitPhrasing(node.caption);
          visitPhrasing(node.credit);
          break;
        case "code":
          if (node.caption) visitPhrasing(node.caption);
          break;
        case "descriptionList":
          for (const item of node.children) {
            if (item.type === "descriptionTerm") visitPhrasing(item.children);
            else visitFlow(item.children);
          }
          break;
        case "algorithm":
          visitPhrasing(node.caption);
          for (const line of node.children) visitPhrasing(line.children);
          break;
        case "blockquote":
        case "section":
          visitFlow(node.children);
          break;
        case "footnoteDefinition":
          definitions.push(node);
          visitFlow(node.children);
          break;
        case "list":
          for (const item of node.children) visitFlow(item.children);
          break;
        case "table": {
          const sections = [
            ...(node.head ? [node.head] : []),
            ...node.bodies,
            ...(node.foot ? [node.foot] : []),
          ];
          visitPhrasing(node.caption);
          for (const section of sections) {
            for (const row of section.children) {
              for (const cell of row.children) visitFlow(cell.children);
            }
          }
          break;
        }
        default:
          break;
      }
    }
  }

  visitFlow(document.children);
  return { definitions, namespace, referenceIds, referenceNodeIds };
}

function ReaderV2Children({
  children,
}: {
  children: readonly ReaderV2RenderableNode[];
}) {
  return children.map((node, index) => (
    <ReaderV2NodeView key={index} node={node} />
  ));
}

function isAbstractHeading(children: readonly ReaderV2PhrasingNode[]) {
  return /^abstract\s*[:.]?$/iu.test(readerV2PhrasingText(children).trim());
}

function ReaderV2HeadingView({
  anchor,
  depth,
  children,
}: {
  anchor?: string | null;
  children: ReaderV2PhrasingNode[];
  depth: 1 | 2 | 3 | 4 | 5 | 6;
}) {
  const index = useContext(FootnoteIndexContext);
  const content = <ReaderV2Children children={children} />;
  const anchorProps = readerAnchorProps(index.namespace, anchor);
  if (depth === 1) return <h1 {...anchorProps}>{content}</h1>;
  if (depth === 2) {
    return <h2 {...anchorProps} data-reader-abstract={isAbstractHeading(children) || undefined}>{content}</h2>;
  }
  if (depth === 3) return <h3 {...anchorProps}>{content}</h3>;
  if (depth === 4) return <h4 {...anchorProps}>{content}</h4>;
  if (depth === 5) return <h5 {...anchorProps}>{content}</h5>;
  return <h6 {...anchorProps}>{content}</h6>;
}

type MetadataStatusTone = "positive" | "caution" | "accent" | "muted";

const METADATA_STATUS_TERMS = new Set(["status", "state", "stage"]);
const IETF_CATEGORY_PILL_RE = /^(?:standards\s+track|best\s+current\s+practice|informational|experimental|historic)$/iu;

function metadataStatusTone(rawValue: string): MetadataStatusTone {
  const value = rawValue.trim();
  if (/^(?:final|active|accepted|living(?:\s+standard)?|published|approved|stable|complete|implemented)\b/iu.test(value)) {
    return "positive";
  }
  if (/^(?:draft|experimental|proposed|review|last\s+call|candidate|provisional|tentative|stage\s*[0-3]\b|work\s+in\s+progress|beta)/iu.test(value)) {
    return "caution";
  }
  if (/^(?:withdrawn|superseded|replaced|deprecated|obsoleted?|rejected|deferred|stagnant|abandoned|historic|retracted|inactive)\b/iu.test(value)) {
    return "muted";
  }
  if (/^(?:standards\s+track|best\s+current\s+practice|stage\s*4\b|informational)\b/iu.test(value)) {
    return "accent";
  }
  return "muted";
}

function metadataPillParagraph(dd: ReaderV2DescriptionDetails) {
  if (dd.children.length !== 1) return undefined;
  const first = dd.children[0];
  if (first?.type !== "paragraph") return undefined;
  if (!first.children.length || !first.children.every((child) => child.type === "text")) {
    return undefined;
  }
  const text = first.children.map((child) => child.value).join("").trim();
  if (!text || text.length > 48) return undefined;
  return { detail: dd, paragraph: first, text };
}

function groupDescriptionListEntries(
  items: readonly (ReaderV2DescriptionDetails | ReaderV2DescriptionTerm)[],
) {
  const groups: Array<{
    terms: ReaderV2DescriptionTerm[];
    details: ReaderV2DescriptionDetails[];
  }> = [];
  for (const item of items) {
    if (item.type === "descriptionTerm") {
      const current = groups[groups.length - 1];
      if (!current || current.details.length > 0) {
        groups.push({ terms: [item], details: [] });
      } else {
        current.terms.push(item);
      }
    } else {
      const current = groups[groups.length - 1];
      if (!current) {
        groups.push({ terms: [], details: [item] });
      } else {
        current.details.push(item);
      }
    }
  }
  return groups.map((group) => ({
    ...group,
    label: group.terms.map((term) => readerV2PhrasingText(term.children).trim().replace(/:$/u, "")).join(" ").trim().toLowerCase(),
  }));
}

function metadataValue(details: readonly ReaderV2DescriptionDetails[]) {
  if (details.length !== 1) return "";
  return readerV2FlowText(details[0]!.children).replace(/\s+/gu, " ").replace(/ ([,;])/gu, "$1").trim();
}

/** Only the adapter's metadata fields, never a glossary in the article. The
 * validated resolution is shared with the surface, including for large papers. */
export function readerDocumentOverview(schema: string, payload: string) {
  const fields = new Map<string, string>();
  const result = resolveReaderDocument(schema, payload);
  if (result.status !== "ready") return { fields, abstractOnly: false };
  const root = result.document.children;
  const blocks = root.length === 1 && root[0]?.type === "section" ? root[0].children : root;
  const list = blocks.find((node) => node.type === "descriptionList" && node.variant === "metadata");
  if (list?.type === "descriptionList") {
    for (const { label, details } of groupDescriptionListEntries(list.children)) {
      const value = metadataValue(details);
      if (label && value && value.length <= 200) fields.set(label, value);
    }
  }
  // A complete capture of a publication landing page can still be just an abstract.
  const first = blocks[0];
  const abstractOnly = first?.type === "heading" && isAbstractHeading(first.children)
    && blocks.every((node) => node === first || node === list || node.type === "paragraph");
  return { fields, abstractOnly };
}

function metadataHighlights(groups: ReturnType<typeof groupDescriptionListEntries>) {
  const highlights: string[] = [];
  for (const { label, details } of groups) {
    const value = metadataValue(details);
    if (!value || value.length > 52) continue;
    switch (label) {
      case "type": highlights.push(value); break;
      case "version": highlights.push(`Version ${value}`); break;
      case "feature name": highlights.push(`Feature · ${value}`); break;
      case "python-version": highlights.push(`Python ${value}`); break;
      case "obsoletes": case "updates": case "replaces": case "requires": case "superseded-by":
        highlights.push(`${label[0]!.toUpperCase()}${label.slice(1).replace("-", " ")} ${value}`);
        break;
    }
    if (highlights.length === 2) break;
  }
  return highlights;
}

function ReaderV2MetadataListView({
  anchor,
  items,
  namespace,
}: {
  anchor?: string | null;
  items: readonly (ReaderV2DescriptionDetails | ReaderV2DescriptionTerm)[];
  namespace: string;
}) {
  const groups = groupDescriptionListEntries(items);
  const hasExplicitStatus = groups.some(({ label }) => METADATA_STATUS_TERMS.has(label));
  let status: ReturnType<typeof metadataPillParagraph>;
  for (const { label, details } of groups) {
    const detail = details[0];
    if (!detail) continue;
    const candidate = metadataPillParagraph(detail);
    if (candidate && (METADATA_STATUS_TERMS.has(label) || (!hasExplicitStatus && label === "category" && IETF_CATEGORY_PILL_RE.test(candidate.text)))) {
      status = candidate;
      break;
    }
  }
  const standaloneStatus = groups.length === 1 && status?.text.toLowerCase().startsWith(`${groups[0]?.label} `);
  const list = (
    <dl
      className="reader-description-list"
      data-variant="metadata"
      data-standalone-status={standaloneStatus || undefined}
      {...readerAnchorProps(namespace, anchor)}
    >
      {groups.map((group, groupIndex) => (
        <div className="reader-metadata-row" key={groupIndex}>
          {group.terms.map((term, termIndex) => (
            <dt key={`t-${termIndex}`} {...readerAnchorProps(namespace, term.anchor)}>
              <ReaderV2Children children={term.children} />
            </dt>
          ))}
          {group.details.map((dd, detailIndex) => (
            <dd key={`d-${detailIndex}`} {...readerAnchorProps(namespace, dd.anchor)}>
              {status?.detail === dd ? (
                <span className="reader-metadata-pill" data-status-tone={metadataStatusTone(status.text)}>
                  <ReaderV2Children children={status.paragraph.children} />
                </span>
              ) : <ReaderV2Children children={dd.children} />}
            </dd>
          ))}
        </div>
      ))}
    </dl>
  );
  if (groups.length <= 1) return list;
  const highlights = metadataHighlights(groups);
  const publication = groups.some(({ label }) => ["anthology id", "paper", "doi", "publisher"].includes(label));
  return (
    <details className="reader-metadata">
      <summary data-reader-chrome="">
        {status ? <span className="reader-metadata-pill" data-status-tone={metadataStatusTone(status.text)}>{status.text}</span> : null}
        {highlights.map((text, index) => <span className="reader-metadata-fact" key={index}>{text}</span>)}
        <span className="reader-metadata-toggle">{publication ? "Publication details" : "Details"}</span>
      </summary>
      {list}
    </details>
  );
}

function ReaderV2TableCellView({ cell }: { cell: ReaderV2TableCell }) {
  const content = <ReaderV2Children children={cell.children} />;
  const props = {
    colSpan: cell.colSpan,
    rowSpan: cell.rowSpan,
    style: cell.align ? { textAlign: cell.align } : undefined,
  } as const;
  return cell.header ? (
    <th {...props} scope={cell.scope ?? undefined}>
      {content}
    </th>
  ) : (
    <td {...props}>{content}</td>
  );
}

function ReaderV2TableRows({ section }: { section: ReaderV2TableSection }) {
  return section.children.map((row: ReaderV2TableRow, rowIndex) => (
    <tr key={rowIndex}>
      {row.children.map((cell, cellIndex) => (
        <ReaderV2TableCellView cell={cell} key={cellIndex} />
      ))}
    </tr>
  ));
}

function readerV2PhrasingText(nodes: readonly ReaderV2PhrasingNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
        case "inlineCode":
          return node.value;
        case "image":
          return node.alt || node.title || "";
        case "math":
          return node.label || node.value;
        case "footnoteReference":
          return node.label;
        case "break":
          return " ";
        case "anchor":
        case "emphasis":
        case "strong":
        case "delete":
        case "insert":
        case "mark":
        case "subscript":
        case "superscript":
        case "keyboard":
        case "abbreviation":
        case "cite":
        case "quote":
        case "link":
          return readerV2PhrasingText(node.children);
      }
    })
    .join(" ");
}

function readerV2FlowText(nodes: readonly ReaderV2FlowNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "heading":
        case "paragraph":
          return readerV2PhrasingText(node.children);
        case "figure":
          return readerV2PhrasingText(node.caption);
        case "code":
          return node.caption ? readerV2PhrasingText(node.caption) : "";
        case "descriptionList":
          return node.children
            .map((item) =>
              item.type === "descriptionTerm"
                ? readerV2PhrasingText(item.children)
                : readerV2FlowText(item.children),
            )
            .filter(Boolean)
            .join(" ");
        case "algorithm":
          return [
            readerV2PhrasingText(node.caption),
            ...node.children.map((line) => readerV2PhrasingText(line.children)),
          ].filter(Boolean).join(" ");
        case "blockquote":
        case "section":
        case "footnoteDefinition":
          return readerV2FlowText(node.children);
        case "list":
          return node.children
            .map((item) => readerV2FlowText(item.children))
            .join(" ");
        case "math":
        case "table":
        case "thematicBreak":
          return "";
      }
    })
    .join(" ");
}

function ReaderV2AlgorithmView({ node }: { node: ReaderV2Algorithm }) {
  const index = useContext(FootnoteIndexContext);
  const hasNumbers = node.children.some((line) => Boolean(line.number));
  return (
    <figure
      className="reader-algorithm"
      data-reader-algorithm=""
      {...readerAnchorProps(index.namespace, node.anchor)}
    >
      {node.caption.length > 0 ? (
        <figcaption className="reader-algorithm-caption">
          <ReaderV2Children children={node.caption} />
        </figcaption>
      ) : null}
      <ol
        className="reader-algorithm-lines"
        data-numbered={hasNumbers ? "true" : undefined}
      >
        {node.children.map((line, lineIndex) => (
          <li className="reader-algorithm-line" key={lineIndex}>
            {hasNumbers ? (
              <span aria-hidden={line.number ? undefined : "true"} className="reader-algorithm-lineno">
                {line.number ?? ""}
              </span>
            ) : null}
            <span
              className="reader-algorithm-content"
              style={line.indent > 0 ? ({ "--alg-indent": String(line.indent) } as React.CSSProperties) : undefined}
            >
              <ReaderV2Children children={line.children} />
            </span>
          </li>
        ))}
      </ol>
    </figure>
  );
}

function ReaderV2TableView({ node }: { node: ReaderV2Table }) {
  const caption = readerV2PhrasingText(node.caption);
  const headerMeaning =
    node.head?.children[0]?.children
      .map((cell) => readerV2FlowText(cell.children))
      .join(" / ") ?? "";
  return (
    <div
      aria-label={tableRegionName(caption || headerMeaning)}
      className="reader-document-table"
      role="region"
      tabIndex={0}
    >
      <table>
        {node.caption.length > 0 ? (
          <caption>
            <ReaderV2Children children={node.caption} />
          </caption>
        ) : null}
        {node.head ? (
          <thead>
            <ReaderV2TableRows section={node.head} />
          </thead>
        ) : null}
        {node.bodies.map((section, index) => (
          <tbody key={index}>
            <ReaderV2TableRows section={section} />
          </tbody>
        ))}
        {node.foot ? (
          <tfoot>
            <ReaderV2TableRows section={node.foot} />
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}

function ReaderV2FootnoteReferenceView({
  node,
}: {
  node: ReaderV2FootnoteReference;
}) {
  const index = useContext(FootnoteIndexContext);
  const referenceId =
    index.referenceNodeIds.get(node) ??
    `${index.namespace}-footnote-ref-u${utf8DomIdentifier(node.identifier)}-1`;
  return (
    <sup className="reader-footnote-reference">
      <a
        aria-label={`Footnote ${node.label}`}
        data-reader-footnote-ref={node.identifier}
        href={`#${footnoteDefinitionId(index, node.identifier)}`}
        id={referenceId}
      >
        {node.label}
      </a>
    </sup>
  );
}

function ReaderV2NodeView({
  node,
}: {
  node: ReaderV2RenderableNode;
}): ReactNode {
  const footnoteIndex = useContext(FootnoteIndexContext);
  switch (node.type) {
    case "text":
      return <HostText value={node.value} />;
    case "anchor":
      return (
        <span {...readerAnchorProps(footnoteIndex.namespace, node.anchor)}>
          <ReaderV2Children children={node.children} />
        </span>
      );
    case "heading":
      return (
        <ReaderV2HeadingView
          anchor={node.anchor}
          children={node.children}
          depth={node.depth}
        />
      );
    case "paragraph":
      return (
        <p>
          <ReaderV2Children children={node.children} />
        </p>
      );
    case "section":
      return (
        <section data-reader-section="" {...readerAnchorProps(footnoteIndex.namespace, node.anchor)}>
          <ReaderV2Children children={node.children} />
        </section>
      );
    case "emphasis":
      return (
        <em>
          <ReaderV2Children children={node.children} />
        </em>
      );
    case "strong":
      return (
        <strong>
          <ReaderV2Children children={node.children} />
        </strong>
      );
    case "delete":
      return (
        <del>
          <ReaderV2Children children={node.children} />
        </del>
      );
    case "insert":
      return (
        <ins>
          <ReaderV2Children children={node.children} />
        </ins>
      );
    case "mark":
      return (
        <mark>
          <ReaderV2Children children={node.children} />
        </mark>
      );
    case "subscript":
      return (
        <sub>
          <ReaderV2Children children={node.children} />
        </sub>
      );
    case "superscript":
      return (
        <sup>
          <ReaderV2Children children={node.children} />
        </sup>
      );
    case "keyboard":
      return (
        <kbd>
          <ReaderV2Children children={node.children} />
        </kbd>
      );
    case "abbreviation":
      return (
        <abbr title={node.title ?? undefined}>
          <ReaderV2Children children={node.children} />
        </abbr>
      );
    case "cite":
      return (
        <cite>
          <ReaderV2Children children={node.children} />
        </cite>
      );
    case "quote":
      return (
        <q>
          <ReaderV2Children children={node.children} />
        </q>
      );
    case "link":
      return (
        <HostLink
          targetAnchor={node.targetAnchor}
          title={node.title ?? undefined}
          url={node.url}
        >
          <ReaderV2Children children={node.children} />
        </HostLink>
      );
    case "image":
      return (
        <HostImage
          alt={node.alt}
          dpr={node.dpr}
          height={node.height}
          maxDisplayWidth={node.maxDisplayWidth}
          sourceUrl={node.url}
          title={node.title ?? undefined}
          width={node.width}
        />
      );
    case "code": {
      const anchorProps = readerAnchorProps(footnoteIndex.namespace, node.anchor);
      if (node.caption && node.caption.length > 0) {
        return (
          <figure className="reader-figure reader-code-figure" {...anchorProps}>
            <RichCodeBlock
              language={node.lang}
              meta={node.meta}
              value={node.value}
            />
            <figcaption>
              <span className="reader-figure-caption">
                <ReaderV2Children children={node.caption} />
              </span>
            </figcaption>
          </figure>
        );
      }
      return (
        <RichCodeBlock
          anchorProps={anchorProps}
          language={node.lang}
          meta={node.meta}
          value={node.value}
        />
      );
    }
    case "descriptionList":
      if (node.variant === "metadata") {
        return (
          <ReaderV2MetadataListView
            anchor={node.anchor}
            items={node.children}
            namespace={footnoteIndex.namespace}
          />
        );
      }
      return (
        <dl
          className="reader-description-list"
          {...readerAnchorProps(footnoteIndex.namespace, node.anchor)}
        >
          {node.children.map((item, index) =>
            item.type === "descriptionTerm" ? (
              <dt
                key={index}
                {...readerAnchorProps(footnoteIndex.namespace, item.anchor)}
              >
                <ReaderV2Children children={item.children} />
              </dt>
            ) : (
              <dd
                key={index}
                {...readerAnchorProps(footnoteIndex.namespace, item.anchor)}
              >
                <ReaderV2Children children={item.children} />
              </dd>
            ),
          )}
        </dl>
      );
    case "inlineCode":
      return <code>{node.value}</code>;
    case "math":
      return (
        <MathFormula
          display={node.display}
          format={node.format}
          label={node.label}
          value={node.value}
        />
      );
    case "footnoteReference":
      return <ReaderV2FootnoteReferenceView node={node} />;
    case "blockquote": {
      const callout = readerV2Callout(node);
      if (callout) {
        return (
          <aside className="reader-callout" data-callout={callout.kind} role="note">
            <p className="reader-callout-title">{callout.title}</p>
            <ReaderV2Children children={callout.children} />
          </aside>
        );
      }
      return (
        <blockquote>
          <ReaderV2Children children={node.children} />
        </blockquote>
      );
    }
    case "list": {
      const children = node.children.map((item, index) => (
        <li key={index} {...readerAnchorProps(footnoteIndex.namespace, item.anchor)}>
          <ReaderV2Children children={item.children} />
        </li>
      ));
      // A tight list (no blank lines between items) reads as one block, as CommonMark renders it.
      const tight = node.spread || node.children.some((item) => item.spread) ? undefined : "";
      return node.ordered ? (
        <ol data-tight={tight} start={node.start ?? undefined}>{children}</ol>
      ) : (
        <ul data-tight={tight}>{children}</ul>
      );
    }
    case "figure":
      return (
        <figure className="reader-figure">
          <div className="reader-figure-media">
            {node.media.map((image, index) => (
              <HostImage
                alt={image.alt}
                dpr={image.dpr}
                height={image.height}
                key={index}
                maxDisplayWidth={image.maxDisplayWidth}
                sourceUrl={image.url}
                title={image.title ?? undefined}
                width={image.width}
              />
            ))}
          </div>
          {node.caption.length > 0 || node.credit.length > 0 ? (
            <figcaption>
              {node.caption.length > 0 ? (
                <span className="reader-figure-caption">
                  <ReaderV2Children children={node.caption} />
                </span>
              ) : null}
              {node.credit.length > 0 ? (
                <span className="reader-figure-credit">
                  <ReaderV2Children children={node.credit} />
                </span>
              ) : null}
            </figcaption>
          ) : null}
        </figure>
      );
    case "algorithm":
      return <ReaderV2AlgorithmView node={node} />;
    case "table":
      return <ReaderV2TableView node={node} />;
    case "footnoteDefinition":
      return null;
    case "thematicBreak":
      return <hr />;
    case "break":
      return <br />;
  }
}

function ReaderV2Footnotes() {
  const index = useContext(FootnoteIndexContext);
  if (index.definitions.length === 0) return null;
  return (
    <section aria-label="Footnotes" className="reader-footnotes">
      <h2 className="reader-footnotes-heading">Notes</h2>
      <ol>
        {index.definitions.map((definition) => {
          const references =
            index.referenceIds.get(definition.identifier) ?? [];
          return (
            <li
              data-reader-footnote-definition={definition.identifier}
              id={footnoteDefinitionId(index, definition.identifier)}
              key={definition.identifier}
            >
              <ReaderV2Children children={definition.children} />
              {references.length > 0 ? (
                <span className="reader-footnote-backlinks">
                  {references.map((referenceId, index) => (
                    <a
                      aria-label={`Back to footnote reference ${index + 1}`}
                      data-reader-footnote-backref={definition.identifier}
                      href={`#${referenceId}`}
                      key={referenceId}
                    >
                      ↩{references.length > 1 ? index + 1 : ""}
                    </a>
                  ))}
                </span>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

const CHUNK_FLOW_THRESHOLD = 60;
const INITIAL_FLOW_BLOCKS = 24;
const STEP_FLOW_BLOCKS = 48;

function flowBlockWeight(node: ReaderV2FlowNode, cap: number): number {
  if (node.type !== "section") return 1;
  let total = 0;
  for (let i = 0; i < node.children.length; i += 1) {
    total += flowBlockWeight(node.children[i]!, cap - total);
    if (total >= cap) return cap;
  }
  return Math.max(1, total);
}

function nextChunkItemCount(
  items: readonly ReaderV2FlowNode[],
  fromIndex: number,
  budgetBlocks: number,
): number {
  let weight = 0;
  let index = fromIndex;
  while (index < items.length) {
    weight += flowBlockWeight(items[index]!, budgetBlocks + 1 - weight);
    index += 1;
    if (weight >= budgetBlocks) break;
  }
  return index;
}

function canChunkDocument(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.requestAnimationFrame === "function" &&
    typeof IntersectionObserver !== "undefined" &&
    !window.document.documentElement.hasAttribute("data-render")
  );
}

const StructuredReaderV2 = memo(function StructuredReaderV2({
  document,
  eager = false,
  omitLeadingTitle,
  onContentComplete,
}: {
  document: ReaderDocumentV2;
  eager?: boolean;
  omitLeadingTitle?: string;
  onContentComplete?: () => void;
}) {
  const surfaceId = useId();
  const namespace = `reader-${utf8DomIdentifier(surfaceId)}`;
  const footnoteIndex = useMemo(
    () => footnoteIndexFor(document, namespace),
    [document, namespace],
  );
  const first = document.children[0];
  // Keep local links to an omitted title pointing at the start of this document.
  const repeatedTitle = omitLeadingTitle && first?.type === "heading" && first.depth === 1 &&
    first.children.every((node) => node.type === "text") &&
    readerV2PhrasingText(first.children).trim() === omitLeadingTitle ? first : undefined;
  const items = repeatedTitle ? document.children.slice(1) : document.children;
  const chunkInfo = useMemo(() => {
    if (eager || !canChunkDocument()) return { shouldChunk: false, initialCount: items.length };
    let totalWeight = 0;
    let initialCount = 0;
    for (let i = 0; i < items.length; i += 1) {
      totalWeight += flowBlockWeight(items[i]!, CHUNK_FLOW_THRESHOLD + 1 - totalWeight);
      if (initialCount === 0 && totalWeight >= INITIAL_FLOW_BLOCKS) {
        initialCount = Math.max(2, i + 1);
      }
      if (totalWeight > CHUNK_FLOW_THRESHOLD) break;
    }
    if (totalWeight <= CHUNK_FLOW_THRESHOLD) {
      return { shouldChunk: false, initialCount: items.length };
    }
    return {
      shouldChunk: true,
      initialCount: Math.min(items.length, Math.max(2, initialCount || 2)),
    };
  }, [eager, items]);
  const [chunkProgress, setChunkProgress] = useState<{
    doc: ReaderDocumentV2;
    count: number;
  }>(() => ({ doc: document, count: chunkInfo.initialCount }));
  const renderedCount = chunkInfo.shouldChunk
    ? chunkProgress.doc === document
      ? chunkProgress.count
      : chunkInfo.initialCount
    : items.length;
  const isComplete = renderedCount >= items.length;
  const completedDocRef = useRef<ReaderDocumentV2 | undefined>(undefined);
  const onContentCompleteRef = useRef(onContentComplete);
  onContentCompleteRef.current = onContentComplete;

  useEffect(() => {
    if (!chunkInfo.shouldChunk || isComplete) return;
    const frame = window.requestAnimationFrame(() => {
      startTransition(() => {
        setChunkProgress((current) => {
          const base = current.doc === document ? current.count : chunkInfo.initialCount;
          return {
            doc: document,
            count: nextChunkItemCount(items, base, STEP_FLOW_BLOCKS),
          };
        });
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [chunkInfo.initialCount, chunkInfo.shouldChunk, document, isComplete, items, renderedCount]);

  useEffect(() => {
    if (!chunkInfo.shouldChunk || !isComplete) return;
    if (completedDocRef.current === document) return;
    completedDocRef.current = document;
    onContentCompleteRef.current?.();
  }, [chunkInfo.shouldChunk, document, isComplete]);

  return (
    <FootnoteIndexContext.Provider value={footnoteIndex}>
      <div
        className="reader-document reader-document-v2"
        data-reader-loss-count={document.losses.length}
        data-reader-schema="reader.document.v2"
        {...readerAnchorProps(namespace, repeatedTitle?.anchor)}
      >
        <ReaderV2Children children={isComplete ? items : items.slice(0, renderedCount)} />
        {isComplete ? <ReaderV2Footnotes /> : null}
      </div>
    </FootnoteIndexContext.Provider>
  );
});

/** The fallback Markdown's text containers, with their string children passed through the host's `renderText`. */
function fallbackTextComponents(renderText: (value: string) => ReactNode) {
  const withText = (children: ReactNode) =>
    Children.map(children, (child) =>
      typeof child === "string" ? renderText(child) : child,
    );
  const tags = ["p", "li", "td", "th", "em", "strong", "del", "h1", "h2", "h3", "h4", "h5", "h6"] as const;
  return Object.fromEntries(
    tags.map((Tag) => [
      Tag,
      ({ children, node: _node, ...props }: { children?: ReactNode; node?: unknown } & Record<string, unknown>) => (
        <Tag {...props}>{withText(children)}</Tag>
      ),
    ]),
  );
}

export const ReaderDocumentSurface = memo(function ReaderDocumentSurface({
  eager,
  fallback,
  fallbackLabel = "Reader fallback",
  hostImageSchemes,
  imageSourceFor,
  omitLeadingTitle,
  onContentComplete,
  onOpenLink,
  payload,
  renderText,
  resolveImageSource,
  resolveRemoteImageSource,
  schema,
  showFallbackNotice = true,
}: ReaderDocumentSurfaceProps) {
  const resolution = useMemo(
    () => resolveReaderDocument(schema, payload),
    [schema, payload],
  );
  const hostPolicy = useMemo<ReaderHostPolicy>(() => {
    assertHostImageSchemes(hostImageSchemes);
    return {
      hostImageSchemes,
      imageBudget: {
        acceptedSources: new Map(),
        requestedUrls: new Set(),
        retainedCharacters: 0,
      },
      imageSourceFor,
      onOpenLink,
      renderText,
      resolveImageSource,
      resolveRemoteImageSource,
    };
  }, [
    hostImageSchemes,
    imageSourceFor,
    onOpenLink,
    payload,
    renderText,
    resolveImageSource,
    resolveRemoteImageSource,
    schema,
  ]);

  if (resolution.status === "ready") {
    return (
      <ReaderHostPolicyContext.Provider value={hostPolicy}>
        <StructuredReaderV2
          document={resolution.document}
          eager={eager}
          omitLeadingTitle={omitLeadingTitle}
          onContentComplete={onContentComplete}
        />
      </ReaderHostPolicyContext.Provider>
    );
  }

  return (
    <ReaderHostPolicyContext.Provider value={hostPolicy}>
      <section
        aria-label={fallbackLabel}
        data-reader-fallback={resolution.reason}
      >
        {showFallbackNotice ? (
          <p role="status">
            Structured view unavailable. Showing the saved{" "}
            {fallback.format === "gfm" ? "GFM" : "plain-text"} fallback.
          </p>
        ) : null}
        {fallback.format === "gfm" ? (
          <div className="reader-document-fallback">
            <ReactMarkdown
              components={{
                ...(renderText ? fallbackTextComponents(renderText) : {}),
                a: ({ children, href, node: _node, title, ...props }) =>
                  href?.startsWith("#") ? (
                    <a {...props} href={href} title={title}>
                      {children}
                    </a>
                  ) : href ? (
                    <HostLink title={title} url={href}>
                      {children}
                    </HostLink>
                  ) : (
                    <>{children}</>
                  ),
                img: ({ alt, src, title }) => (
                  <HostImage
                    alt={alt ?? ""}
                    sourceUrl={src ?? ""}
                    title={title}
                  />
                ),
              }}
              remarkPlugins={[remarkGfm]}
              skipHtml
            >
              {omitLeadingTitle ? fallback.content.replace(/^(?:[ \t]*\r?\n)* {0,3}#[ \t]+([^\r\n]+)(?:\r?\n|$)/,
                (line, title: string) => title.trim() === omitLeadingTitle ? "" : line) : fallback.content}
            </ReactMarkdown>
          </div>
        ) : (
          <p style={{ whiteSpace: "pre-wrap" }}>{fallback.content}</p>
        )}
      </section>
    </ReaderHostPolicyContext.Provider>
  );
});
