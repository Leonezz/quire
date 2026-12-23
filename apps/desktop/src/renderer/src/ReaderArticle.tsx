import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, Ref } from "react";
import {
  formatShowNotesMarkdown,
  isCollapsedShowNotesReader,
  splitShowNotesTimestamps,
} from "@read/normalize/contract";
import { ReaderDocumentSurface } from "@read/reader";
import { formatMediaClock } from "@read/ui";
import { IMAGE_SCHEME, type ArtifactInfo, type ArtifactType, type MaterialRecord, type MaterialViewContent } from "../../shared/contracts";
import { ArtifactSurface } from "./ArtifactCitations";
import { ArtifactCanvas } from "./ArtifactFrame";
import { hostLabel } from "./ArtifactLineage";
import { materialOriginBadge } from "./format";
import { headerParts } from "./materialMeta";
import { prefsStyle, type ReadingPrefs } from "./readingPrefs";

const ignoreMaterial = () => undefined;
/** What resolveImage answers with in the app: main serves it from disk (image-protocol.ts). */
const HOST_IMAGE_SCHEMES = [`${IMAGE_SCHEME}:`] as const;

const ARTIFACT_TYPE_LABELS: Record<ArtifactType, string> = { markdown: "", code: "Code", html: "HTML", svg: "SVG", react: "Interactive", mermaid: "Diagram" };

/** When an artifact was last written, as the byline shows it: "Oct 15, 2026". */
export function artifactDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** "Interactive", "Code (python)" for an artifact that is not plain Markdown; empty otherwise. Its versions are the reader's (ArtifactVersions.tsx). */
export function artifactLabel(artifact: ArtifactInfo | undefined): string {
  if (!artifact) return "";
  return artifact.type === "code" && artifact.language ? `${ARTIFACT_TYPE_LABELS.code} (${artifact.language})` : ARTIFACT_TYPE_LABELS[artifact.type];
}

export type ImageResolver = (url: string, signal: AbortSignal) => Promise<string | undefined>;

export interface ReaderArticleProps {
  material: MaterialRecord;
  content: MaterialViewContent;
  prefs: ReadingPrefs;
  /** Must be stable (useCallback or module-level): the surface keys its image cache by resolver identity. */
  resolveImage: ImageResolver;
  onOpenLink: (url: string) => void;
  /** The app's viewport scrolls itself (and hides its bar); the render harness lets the page grow with the article instead. */
  scrolls?: boolean | undefined;
  viewportRef?: Ref<HTMLDivElement> | undefined;
  bodyRef?: Ref<HTMLElement> | undefined;
  /** Opens a cited material (at the passage the citation quotes); with it an agent artifact's citations become numbered references and a Sources list. */
  onOpenMaterial?: ((id: string, quote?: string) => void) | undefined;
  /** An agent artifact's host line opens its sources; without it the line is plain text. */
  onShowSources?: (() => void) | undefined;
  /** Appended to the byline line (the app's "Open original ↗"). */
  bylineExtra?: ReactNode;
  /** Video materials: inline 680px 16:9 hero stage placed directly below the byline. */
  hero?: ReactNode;
  /** Between the byline and the body (the app's quality / text-view banners). */
  banner?: ReactNode;
  /** Hands an error an artifact hit while running to the agent, to fix the artifact. */
  onFixArtifact?: ((error: string) => void) | undefined;
  /** Transcript view: the currently spoken paragraph index, highlighted with a calm left rule. */
  activeParagraphIndex?: number | undefined;
  /** Transcript view: seeks and plays from a clicked margin timestamp. */
  onSeekTime?: ((seconds: number) => void) | undefined;
  /** Video materials: clicking an inline keyframe `<figure>` expands the top video stage at that timestamp. */
  onSelectKeyframeTime?: ((seconds: number) => void) | undefined;
  /** Disable progressive chunked mounting so the whole document renders on frame 1. */
  eager?: boolean | undefined;
  /** Fired once when progressive chunked mounting completes. */
  onContentComplete?: (() => void) | undefined;
}

interface MarginStamp {
  paragraphIndex: number;
  startSec: number;
  top: number;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") ref(value);
  else (ref as { current: T | null }).current = value;
}

function parseCaptionTimestamp(text: string): number | undefined {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\b/.exec(text.trim());
  if (!m) return undefined;
  if (m[3] !== undefined) {
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

function offsetTopWithin(el: HTMLElement, ancestor: HTMLElement): number {
  let top = 0;
  let cur: HTMLElement | null = el;
  while (cur && cur !== ancestor) {
    top += cur.offsetTop;
    const next = cur.offsetParent as HTMLElement | null;
    if (next && next !== ancestor) {
      top += next.clientTop;
    }
    cur = next;
  }
  if (cur === ancestor) return top;
  const aRect = ancestor.getBoundingClientRect();
  const eRect = el.getBoundingClientRect();
  return aRect.height > 0 || eRect.height > 0 ? eRect.top - aRect.top : el.offsetTop;
}

/**
 * The article column as a reader sees it: host, title, byline and the document surface, laid out with the reading prefs.
 * ReaderView wraps it with the reader's chrome; RenderHarness.tsx renders it alone for the eval capture, so the two never drift.
 */
export const ReaderArticle = memo(function ReaderArticle({ material, content, prefs, resolveImage, onOpenLink, onOpenMaterial, scrolls = true, viewportRef, bodyRef, onShowSources, bylineExtra, hero, banner, onFixArtifact, activeParagraphIndex, onSeekTime, onSelectKeyframeTime, eager, onContentComplete }: ReaderArticleProps) {
  const articleRef = useRef<HTMLElement | null>(null);
  const setBodyRefs = useCallback((node: HTMLElement | null) => {
    articleRef.current = node;
    assignRef(bodyRef, node);
  }, [bodyRef]);
  const [stamps, setStamps] = useState<MarginStamp[]>([]);
  const timeAnchors = content.timeAnchors;

  useEffect(() => {
    const article = articleRef.current;
    if (!article || !timeAnchors || timeAnchors.length === 0) {
      setStamps([]);
      return;
    }
    let cancelled = false;
    const syncLayout = () => {
      if (cancelled) return;
      const paragraphs = article.querySelectorAll<HTMLParagraphElement>(
        ".reader-document > p, .reader-document > section > p",
      );
      // Pass 1: compute desired speaker headers and diff DOM attributes WITHOUT stripping unchanged ones
      // (stripping all `data-speaker` attributes first would shrink scrollHeight and clamp `viewport.scrollTop`).
      let prevSpeaker: string | undefined;
      const wantedSpeakers = new Map<HTMLParagraphElement, string>();
      const targets: Array<{ anchor: (typeof timeAnchors)[number]; p: HTMLParagraphElement; hasSpeaker: boolean }> = [];
      for (const anchor of timeAnchors) {
        const p = paragraphs[anchor.paragraphIndex];
        if (!p) continue;
        const hasSpeaker = Boolean(anchor.speaker && anchor.speaker !== prevSpeaker);
        if (hasSpeaker && anchor.speaker) {
          wantedSpeakers.set(p, anchor.speaker);
        }
        prevSpeaker = anchor.speaker;
        targets.push({ anchor, p, hasSpeaker });
      }
      paragraphs.forEach((p) => {
        const wanted = wantedSpeakers.get(p);
        if (wanted !== undefined) {
          if (p.getAttribute("data-speaker") !== wanted) {
            p.setAttribute("data-speaker", wanted);
            p.setAttribute("data-speaker-alt", `${wanted}: `);
          }
        } else if (p.hasAttribute("data-speaker")) {
          p.removeAttribute("data-speaker");
          p.removeAttribute("data-speaker-alt");
        }
      });

      // Pass 2: read settled layout offset relative to `article` after all attribute mutations complete.
      const measured: MarginStamp[] = [];
      for (const { anchor, p, hasSpeaker } of targets) {
        const baseTop = offsetTopWithin(p, article);
        let lineOffset = 0;
        if (!hasSpeaker && typeof window !== "undefined") {
          const lh = Number.parseFloat(window.getComputedStyle(p).lineHeight);
          lineOffset = Number.isFinite(lh) && lh > 18 ? Math.round((lh - 18) / 2) : 4;
        }
        measured.push({
          paragraphIndex: anchor.paragraphIndex,
          startSec: anchor.startSec,
          top: Math.round(baseTop) + lineOffset,
        });
      }
      setStamps(measured);
    };

    const frame = requestAnimationFrame(syncLayout);
    article.addEventListener("load", syncLayout, true);
    void document.fonts?.ready?.then(syncLayout);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(syncLayout);
      observer.observe(article);
      const docRoot = article.querySelector(".reader-document");
      if (docRoot) observer.observe(docRoot);
      article.querySelectorAll("[data-reader-chrome]").forEach((el) => observer?.observe(el));
    }
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      article.removeEventListener("load", syncLayout, true);
      observer?.disconnect();
    };
  }, [timeAnchors, content.reader?.payload, content.markdown, material.media?.transcriptOrigin, Boolean(hero), prefs]);

  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    const paragraphs = article.querySelectorAll<HTMLParagraphElement>(
      ".reader-document > p, .reader-document > section > p",
    );
    paragraphs.forEach((p, idx) => {
      if (activeParagraphIndex !== undefined && idx === activeParagraphIndex) {
        p.setAttribute("data-active-turn", "true");
      } else {
        p.removeAttribute("data-active-turn");
      }
    });
  }, [activeParagraphIndex, timeAnchors, content.reader?.payload]);

  const isShowNotes = content.view === "shownotes" || content.mediaType === "text/x-quire-shownotes";
  const seekRef = useRef(onSeekTime);
  seekRef.current = onSeekTime;
  const hasSeekTime = Boolean(onSeekTime);

  const renderShowNotesText = useCallback((value: string): ReactNode => {
    const parts = splitShowNotesTimestamps(value);
    if (parts.length === 1 && typeof parts[0] === "string") return value;
    return parts.map((part, idx) => {
      if (typeof part === "string") return part;
      return (
        <button
          key={`${idx}-${part.seconds}`}
          type="button"
          data-reader-searchable=""
          onClick={() => seekRef.current?.(part.seconds)}
          aria-label={`Jump to ${part.label}`}
          className="shownotes-timestamp mr-1 inline-flex cursor-pointer items-baseline rounded-[5px] border-0 bg-fill px-1.5 py-0.5 font-mono text-[0.82em] leading-[1.35] font-medium text-accent-text tabular-nums transition-colors hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring"
        >
          {part.raw}
        </button>
      );
    });
  }, []);

  const showNotesUpgrade = useMemo(() => {
    if (!isShowNotes) return undefined;
    const raw = content.markdown ?? content.plain ?? "";
    const formatted = formatShowNotesMarkdown(raw);
    const upgrade = isCollapsedShowNotesReader(content.reader?.payload, formatted);
    return { formatted, upgrade };
  }, [content.markdown, content.plain, content.reader?.payload, isShowNotes]);

  const fallback = useMemo(() => {
    if (showNotesUpgrade && showNotesUpgrade.formatted) {
      return { content: showNotesUpgrade.formatted, format: "gfm" as const };
    }
    return content.markdown
      ? { content: content.markdown, format: "gfm" as const }
      : { content: content.plain ?? "", format: "plain" as const };
  }, [content.markdown, content.plain, showNotesUpgrade]);

  const useFallbackForShowNotes = Boolean(showNotesUpgrade?.upgrade);
  const surface = {
    schema: useFallbackForShowNotes ? "none" : (content.reader?.schema ?? "none"),
    payload: useFallbackForShowNotes ? "" : (content.reader?.payload ?? ""),
    fallback,
    onOpenLink,
    hostImageSchemes: HOST_IMAGE_SCHEMES,
    resolveImageSource: resolveImage,
    resolveRemoteImageSource: resolveImage,
    showFallbackNotice: false,
    ...(material.origin === "file" && content.view === "markdown" ? { omitLeadingTitle: material.title } : {}),
    ...(isShowNotes && hasSeekTime ? { renderText: renderShowNotesText } : {}),
    ...(eager ? { eager } : {}),
    ...(onContentComplete ? { onContentComplete } : {}),
  };
  const host = hostLabel(material);
  const originBadge = material.origin === "agent" ? undefined : materialOriginBadge(material);
  const lineageCount = material.origin === "agent" ? (material.lineage?.length ?? 0) : 0;
  const handleArticleClick = useCallback((event: React.MouseEvent<HTMLElement>) => {
    if (!onSelectKeyframeTime || !(event.target instanceof Element)) return;
    if (event.target.closest("a, button")) return;
    const figure = event.target.closest(".reader-document figure");
    if (!figure) return;
    const caption = figure.querySelector("figcaption")?.textContent ?? "";
    const sec = parseCaptionTimestamp(caption);
    if (sec !== undefined) {
      onSelectKeyframeTime(sec);
    }
  }, [onSelectKeyframeTime]);

  const hasMarginTimestamps = Boolean(timeAnchors && timeAnchors.length > 0);
  const horizontalPad = hasMarginTimestamps
    ? "pl-22 pr-14 @max-[719px]/page:pl-18 @max-[719px]/page:pr-7 @max-[519px]/page:pl-14 @max-[519px]/page:pr-4"
    : "px-14 @max-[719px]/page:px-8 @max-[519px]/page:px-5";
  return (
    <div ref={viewportRef} className={`reader-viewport ${horizontalPad} ${material.media ? "pb-[156px]" : "pb-[120px]"} pt-12 @max-[519px]/page:pt-8${scrolls ? " overflow-y-auto overflow-x-hidden" : ""}`} style={prefsStyle(prefs)}>
      <article ref={setBodyRefs} lang={material.meta.language || material.lang} dir={material.dir}
        onClick={onSelectKeyframeTime ? handleArticleClick : undefined} data-view={content.view} data-video-figures={onSelectKeyframeTime ? "true" : undefined} className="reader-body relative" style={{ textAlign: prefs.justify ? "justify" : "start" }}>
        {stamps.length > 0 ? (
          <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-[calc(100%+18px)] select-none @max-[519px]/page:right-[calc(100%+8px)]">
            {stamps.map((stamp) => {
              const isActive = activeParagraphIndex === stamp.paragraphIndex;
              return (
                <button
                  key={`${stamp.paragraphIndex}-${stamp.startSec}`}
                  type="button"
                  tabIndex={-1}
                  onClick={() => onSeekTime?.(stamp.startSec)}
                  style={{ top: stamp.top }}
                  className={`pointer-events-auto absolute right-0 inline-flex h-[18px] cursor-pointer items-center whitespace-nowrap rounded-control border-0 bg-transparent px-1 py-0 font-mono text-[11.5px] leading-[18px] tabular-nums transition-colors hover:bg-fill hover:text-label @max-[519px]/page:text-[10.5px] ${isActive ? "font-semibold text-accent-text" : "text-label-3"}`}
                >
                  {formatMediaClock(stamp.startSec)}
                </button>
              );
            })}
          </div>
        ) : null}
        {lineageCount && onShowSources
          ? <button type="button" data-reader-chrome="" className="mb-3 block select-none cursor-default border-0 bg-transparent p-0 text-[13px] font-medium text-accent-text hover:underline" onClick={onShowSources}>{host} · sources in Info</button>
          : (
            <p data-reader-chrome="" className="mb-3 flex select-none items-center gap-2 text-[13px] font-medium text-accent-text">
              {originBadge ? (
                <span className={`rounded-pill px-2 py-px text-[11px] font-medium leading-[15px] ${originBadge.tone === "accent" ? "bg-accent-soft text-accent-text" : "bg-fill text-label-2"}`}>
                  {originBadge.label}
                </span>
              ) : null}
              <span className="text-label-2">{host}</span>
            </p>
          )}
        <h1>{material.title}</h1>
        <div data-reader-chrome="" className="reader-byline mb-8 flex select-none flex-wrap items-baseline gap-x-3 gap-y-1 text-[13px] leading-5 text-label-2">
          {headerParts(material.meta).map((part, index) => <span key={`${index}-${part}`}>{part}</span>)}
          {artifactLabel(material.artifact) ? <span>{artifactLabel(material.artifact)}</span> : null}
          {material.origin === "agent" && material.artifact ? <span>{artifactDate(material.artifact.updatedAt)}</span> : null}
          {content.reader || fallback.content.trim() ? <span>{content.readingMinutes} min</span> : null}
          {bylineExtra}
        </div>
        {hero}
        {banner ? <div data-reader-chrome="" className="select-none [&_[role=alert]]:select-text">{banner}</div> : null}
        {content.artifactBody ? null : material.origin === "agent" && onOpenMaterial
          ? <ArtifactSurface material={material} markdown={content.markdown} onOpenMaterial={onOpenMaterial} {...surface} />
          : <ReaderDocumentSurface {...surface} />}
      </article>
      {/* An artifact that renders outside the reader takes the column's full width, not the reading measure. */}
      {content.artifactBody ? <ArtifactCanvas material={material} artifact={content.artifactBody} onOpenLink={onOpenLink} onOpenMaterial={onOpenMaterial ?? ignoreMaterial} onFix={onFixArtifact} /> : null}
    </div>
  );
});
