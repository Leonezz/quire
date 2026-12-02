import {
  Slider,
  SliderThumb,
  SliderTrack,
  ToggleButton,
} from "react-aria-components";
import {
  ArrowDownToLine,
  Check,
  Columns2,
  LocateFixed,
  Maximize2,
  Minimize2,
  MonitorPlay,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { Menu, MenuItem, MenuTrigger } from "./Menu";
import { cx } from "../cx";

export const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export function formatMediaClock(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export type MediaCacheBadgeState =
  | { status: "none" }
  | { status: "downloading"; percent?: number | undefined }
  | { status: "cached"; sizeLabel?: string | undefined };

export interface CompanionPlayerProps {
  playing: boolean;
  positionSec: number;
  durationSec: number;
  playbackSpeed: number;
  skipBackSec?: number | undefined;
  skipForwardSec?: number | undefined;
  chapterTitle?: string | undefined;
  /** True when playback automatically scrolls the active transcript paragraph into view. */
  following?: boolean | undefined;
  /** True when the reader manually scrolled away during playback; reveals the return button. */
  drifted?: boolean | undefined;
  /** Video materials: shows the toggle for the companion video stage (`m`) and side-by-side split view. */
  hasVideo?: boolean | undefined;
  videoOpen?: boolean | undefined;
  videoSplit?: boolean | undefined;
  cacheState?: MediaCacheBadgeState | undefined;
  onTogglePlay: () => void;
  onSeek: (seconds: number) => void;
  onSkip: (deltaSeconds: number) => void;
  onSpeedChange: (speed: number) => void;
  onToggleFollow?: (() => void) | undefined;
  onJumpToCurrent?: (() => void) | undefined;
  onToggleVideo?: (() => void) | undefined;
  onToggleVideoSplit?: (() => void) | undefined;
  onToggleCache?: (() => void) | undefined;
  className?: string | undefined;
}

/**
 * Single-line companion audio/video bar anchored at the bottom of a media material.
 * Never steals `Space` from page scrolling; scrubbable by pointer and arrow keys.
 */
export function CompanionPlayer({
  playing,
  positionSec,
  durationSec,
  playbackSpeed,
  skipBackSec = 15,
  skipForwardSec = 30,
  chapterTitle,
  following = true,
  drifted = false,
  hasVideo = false,
  videoOpen = false,
  videoSplit = false,
  cacheState,
  onTogglePlay,
  onSeek,
  onSkip,
  onSpeedChange,
  onToggleFollow,
  onJumpToCurrent,
  onToggleVideo,
  onToggleVideoSplit,
  onToggleCache,
  className,
}: CompanionPlayerProps) {
  const maxSec = Math.max(1, Math.ceil(durationSec || positionSec || 1));
  const clampedPos = Math.min(maxSec, Math.max(0, Math.floor(positionSec)));
  const fillPercent = Math.min(100, Math.max(0, (clampedPos / maxSec) * 100));
  const speedItems = PLAYBACK_SPEEDS.map((s) => ({ id: String(s), speed: s, label: `${s}×` }));

  return (
    <div
      role="region"
      aria-label="Media player"
      className={cx(
        "glass-strong flex flex-col gap-1 rounded-card px-3 py-2 shadow-float",
        className,
      )}
    >
      {(chapterTitle || (drifted && onJumpToCurrent)) ? (
        <div className="flex min-w-0 items-center justify-between gap-2 px-0.5 text-[11.5px]">
          <span className="min-w-0 truncate text-label-2">{chapterTitle ?? ""}</span>
          {drifted && onJumpToCurrent ? (
            <Button
              variant="plain"
              size="sm"
              className="h-5 px-2 text-[11.5px]"
              onPress={onJumpToCurrent}
            >
              <Icon of={LocateFixed} size="sm" />
              Jump to {formatMediaClock(clampedPos)}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="flex items-center gap-1.5">
        <Button
          variant="primary"
          size="sm"
          aria-label={playing ? "Pause (k)" : "Play (k)"}
          onPress={onTogglePlay}
        >
          <Icon of={playing ? Pause : Play} size="sm" />
        </Button>

        <Button
          variant="quiet"
          size="sm"
          aria-label={`Back ${skipBackSec} seconds (j)`}
          onPress={() => onSkip(-skipBackSec)}
        >
          <Icon of={RotateCcw} size="sm" />
        </Button>

        <Button
          variant="quiet"
          size="sm"
          aria-label={`Forward ${skipForwardSec} seconds (l)`}
          onPress={() => onSkip(skipForwardSec)}
        >
          <Icon of={RotateCw} size="sm" />
        </Button>

        <span className="min-w-[88px] px-1 text-center text-[12px] font-medium tabular-nums text-label-2">
          {formatMediaClock(clampedPos)}
          <span className="text-label-3"> / {durationSec > 0 ? formatMediaClock(durationSec) : "--:--"}</span>
        </span>

        <Slider
          aria-label="Playback position"
          minValue={0}
          maxValue={maxSec}
          step={1}
          value={clampedPos}
          onChange={(val) => onSeek(typeof val === "number" ? val : val[0] ?? 0)}
          className="flex min-w-[96px] flex-1 items-center px-1.5"
        >
          <SliderTrack className="relative h-5 w-full cursor-pointer">
            <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 overflow-hidden rounded-pill bg-fill-2">
              <div
                className="h-full rounded-pill bg-accent"
                style={{ width: `${fillPercent}%` }}
              />
            </div>
            <SliderThumb
              aria-label="Seek"
              className="top-1/2 size-3 rounded-full bg-accent outline-none transition-[scale] data-[dragging]:scale-125 data-[focus-visible]:ring-[3px] data-[focus-visible]:ring-accent-ring"
            />
          </SliderTrack>
        </Slider>

        <MenuTrigger>
          <Button
            variant="quiet"
            size="sm"
            aria-label={`Playback speed: ${playbackSpeed}×`}
            className="px-2 tabular-nums text-[12px]"
          >
            {playbackSpeed}×
          </Button>
          <Menu
            aria-label="Playback speed"
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[String(playbackSpeed)]}
            items={speedItems}
            onSelectionChange={(keys) => {
              const key = keys === "all" ? undefined : [...keys][0];
              const next = Number(key);
              if (Number.isFinite(next) && next > 0 && next !== playbackSpeed) onSpeedChange(next);
            }}
          >
            {(item) => (
              <MenuItem id={item.id} textValue={item.label}>
                <span className="tabular-nums">{item.label}</span>
              </MenuItem>
            )}
          </Menu>
        </MenuTrigger>

        {hasVideo && onToggleVideo ? (
          <ToggleButton
            aria-label={videoOpen ? "Hide video (m)" : "Show video (m)"}
            isSelected={videoOpen}
            onChange={() => onToggleVideo()}
            className={cx(
              "inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-pill px-2.5 text-[11.5px] font-medium outline-none transition-colors duration-100",
              "text-label-2 data-[hovered]:bg-fill data-[hovered]:text-label",
              "data-[selected]:bg-accent-soft data-[selected]:text-accent-text",
              "data-[focus-visible]:ring-[3px] data-[focus-visible]:ring-accent-ring",
            )}
          >
            <Icon of={MonitorPlay} size="sm" />
            <span>Video</span>
          </ToggleButton>
        ) : null}

        {hasVideo && onToggleVideoSplit ? (
          <ToggleButton
            aria-label={videoSplit && videoOpen ? "Exit split video" : "Split video beside transcript"}
            isSelected={videoSplit && videoOpen}
            onChange={() => onToggleVideoSplit()}
            className={cx(
              "inline-flex h-7 min-w-7 items-center justify-center rounded-pill px-2 text-[11.5px] font-medium outline-none transition-colors duration-100",
              "text-label-2 data-[hovered]:bg-fill data-[hovered]:text-label",
              "data-[selected]:bg-accent-soft data-[selected]:text-accent-text",
              "data-[focus-visible]:ring-[3px] data-[focus-visible]:ring-accent-ring",
            )}
          >
            <Icon of={Columns2} size="sm" />
          </ToggleButton>
        ) : null}

        {onToggleFollow ? (
          <ToggleButton
            aria-label="Follow transcript"
            isSelected={following && !drifted}
            onChange={() => onToggleFollow()}
            className={cx(
              "inline-flex h-7 min-w-7 items-center justify-center rounded-pill px-2 text-[11.5px] font-medium outline-none transition-colors duration-100",
              "text-label-2 data-[hovered]:bg-fill data-[hovered]:text-label",
              "data-[selected]:bg-accent-soft data-[selected]:text-accent-text",
              "data-[focus-visible]:ring-[3px] data-[focus-visible]:ring-accent-ring",
            )}
          >
            <Icon of={LocateFixed} size="sm" />
          </ToggleButton>
        ) : null}

        {onToggleCache && cacheState ? (
          cacheState.status === "cached" ? (
            <MenuTrigger>
              <Button
                variant="quiet"
                size="sm"
                aria-label={
                  cacheState.sizeLabel
                    ? `Downloaded offline (${cacheState.sizeLabel})`
                    : "Downloaded offline"
                }
                className="text-accent-text"
              >
                <Icon of={Check} size="sm" />
              </Button>
              <Menu
                aria-label="Offline download"
                items={[
                  {
                    id: "remove",
                    label: cacheState.sizeLabel
                      ? `Remove offline copy (${cacheState.sizeLabel})`
                      : "Remove offline copy",
                  },
                ]}
                onAction={(key) => {
                  if (key === "remove") onToggleCache();
                }}
              >
                {(item) => (
                  <MenuItem id={item.id} textValue={item.label}>
                    {item.label}
                  </MenuItem>
                )}
              </Menu>
            </MenuTrigger>
          ) : (
            <Button
              variant="quiet"
              size="sm"
              isDisabled={cacheState.status === "downloading"}
              aria-label={
                cacheState.status === "downloading"
                  ? "Downloading for offline playback"
                  : "Download for offline playback"
              }
              onPress={onToggleCache}
            >
              {cacheState.status === "downloading" ? (
                <span className="px-1 text-[11px] tabular-nums text-label-2">
                  {cacheState.percent !== undefined ? `${cacheState.percent}%` : "…"}
                </span>
              ) : (
                <Icon of={ArrowDownToLine} size="sm" />
              )}
            </Button>
          )
        ) : null}
      </div>
    </div>
  );
}

export interface NowPlayingBarProps {
  title: string;
  subtitle?: string | undefined;
  playing: boolean;
  positionSec: number;
  durationSec: number;
  onTogglePlay: () => void;
  onOpen: () => void;
  onClose: () => void;
  className?: string | undefined;
}

/**
 * Compact persistent mini-player shown at the bottom of the sidebar when audio continues
 * playing while the reader browses Inbox, Queue, or another material.
 */
export function NowPlayingBar({
  title,
  subtitle,
  playing,
  positionSec,
  durationSec,
  onTogglePlay,
  onOpen,
  onClose,
  className,
}: NowPlayingBarProps) {
  const progress = durationSec > 0 ? Math.min(100, Math.max(0, (positionSec / durationSec) * 100)) : 0;
  return (
    <div
      role="region"
      aria-label="Now playing"
      className={cx(
        "mx-2.5 mb-1.5 overflow-hidden rounded-card bg-fill px-2.5 py-2 shadow-[inset_0_0_0_1px_var(--separator-soft)]",
        className,
      )}
    >
      <div className="flex items-center gap-1.5">
        <Button
          variant="quiet"
          size="sm"
          aria-label={playing ? "Pause" : "Play"}
          onPress={onTogglePlay}
        >
          <Icon of={playing ? Pause : Play} size="sm" />
        </Button>
        <button
          type="button"
          onClick={onOpen}
          className="flex min-w-0 flex-1 cursor-default flex-col border-0 bg-transparent p-0 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-accent-ring rounded-control"
        >
          <span className="truncate text-[12.5px] font-medium leading-[16px] text-label">
            {title}
          </span>
          <span className="truncate text-[11px] leading-[14px] tabular-nums text-label-2">
            {subtitle ? `${subtitle} · ` : ""}
            {formatMediaClock(positionSec)}
          </span>
        </button>
        <Button
          variant="quiet"
          size="sm"
          aria-label="Stop playback"
          onPress={onClose}
        >
          <Icon of={X} size="sm" />
        </Button>
      </div>
      {durationSec > 0 ? (
        <div className="mt-1.5 h-[2px] w-full overflow-hidden rounded-pill bg-separator-soft">
          <div className="h-full bg-accent" style={{ width: `${progress}%` }} />
        </div>
      ) : null}
    </div>
  );
}

export interface VideoDockFrameProps {
  title?: string | undefined;
  onClose: () => void;
  children?: React.ReactNode;
  className?: string | undefined;
}

/**
 * Collapsible top video stage (`m`) for video materials. Bounded in height so the transcript
 * stays the primary reading surface rather than turning the page into a full-screen theater.
 */
export function VideoDockFrame({
  title,
  onClose,
  children,
  className,
}: VideoDockFrameProps) {
  return (
    <div
      role="region"
      aria-label="Companion video"
      className={cx(
        "border-b border-separator-soft bg-surface px-6 py-2.5",
        className,
      )}
    >
      <div className="mx-auto flex max-w-[680px] flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2 text-[11.5px] text-label-2">
          <span className="min-w-0 truncate font-medium">{title ?? "Video"}</span>
          <Button
            variant="quiet"
            size="sm"
            aria-label="Hide video (m)"
            onPress={onClose}
          >
            <Icon of={X} size="sm" />
          </Button>
        </div>
        <div className="mx-auto aspect-video max-h-[240px] w-full max-w-[426px] overflow-hidden rounded-control bg-[#0b0c0f] shadow-sm">
          {children}
        </div>
      </div>
    </div>
  );
}

export type VideoStageLayout = "inline-pip" | "split";
export type VideoPipCorner = "bottom-right" | "bottom-left" | "top-right" | "top-left";
export type VideoPipSize = "sm" | "md";
export type VideoResizeHandle = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se";
export type VideoStageDisplayMode = "hidden" | "inline" | "pip" | "split";

export interface VideoChapterItem {
  startSec: number;
  title: string;
}

export interface VideoInlineHeroProps {
  slotRef?: React.Ref<HTMLDivElement> | undefined;
  state: "cover" | "live" | "pip" | "pip-closed";
  posterSrc?: string | undefined;
  durationSec?: number | undefined;
  audioPlaying?: boolean | undefined;
  onPlay: () => void;
  onOpenPip?: (() => void) | undefined;
  onOpenSplit: () => void;
  onReturnInline?: (() => void) | undefined;
  className?: string | undefined;
}

/**
 * Full reading-measure (`680px`, `16:9`) inline video hero placed directly beneath the article
 * byline. Preserves its `aspect-video` box even while the live player floats in a corner PiP so
 * scrolling across the fold never causes a layout shift, and never vanishes from the article.
 */
export function VideoInlineHero({
  slotRef,
  state,
  posterSrc,
  durationSec,
  audioPlaying = false,
  onPlay,
  onOpenPip,
  onOpenSplit,
  onReturnInline,
  className,
}: VideoInlineHeroProps) {
  return (
    <div
      ref={slotRef}
      data-reader-chrome=""
      className={cx(
        "mb-7 aspect-video w-full overflow-hidden rounded-card select-none",
        className,
      )}
    >
      {state === "cover" ? (
        <div className="group relative flex h-full w-full items-center justify-center bg-[#0b0c0f] shadow-sm">
          {posterSrc ? (
            <img
              src={posterSrc}
              alt=""
              className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-75 transition-opacity duration-(--duration-fast) group-hover:opacity-85"
            />
          ) : null}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/65 via-black/20 to-black/30"
          />
          <div className="absolute right-2.5 top-2.5 z-10 flex items-center gap-1 opacity-0 transition-opacity duration-(--duration-quick) group-hover:opacity-100 focus-within:opacity-100">
            {onOpenPip ? (
              <Button
                size="sm"
                variant="quiet"
                aria-label="Float video in window"
                onPress={onOpenPip}
                className="bg-black/55 text-white/90 backdrop-blur-md data-[hovered]:bg-black/75 data-[hovered]:text-white"
              >
                <Icon of={PictureInPicture2} size="sm" />
                Float
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="quiet"
              aria-label="Split video beside transcript"
              onPress={onOpenSplit}
              className="bg-black/55 text-white/90 backdrop-blur-md data-[hovered]:bg-black/75 data-[hovered]:text-white"
            >
              <Icon of={Columns2} size="sm" />
              Split
            </Button>
          </div>
          <Button
            variant="primary"
            size="md"
            aria-label={audioPlaying ? "Show video" : "Play video"}
            onPress={onPlay}
            className="relative z-10 shadow-float"
          >
            <Icon of={audioPlaying ? MonitorPlay : Play} size="md" />
            <span>{audioPlaying ? "Show video" : "Play video"}</span>
            {!audioPlaying && durationSec && durationSec > 0 ? (
              <span className="tabular-nums opacity-85">· {formatMediaClock(durationSec)}</span>
            ) : null}
          </Button>
        </div>
      ) : state === "pip" || state === "pip-closed" ? (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 rounded-card bg-fill px-4 text-center shadow-[inset_0_0_0_1px_var(--separator-soft)]">
          <span className="text-[12.5px] text-label-2">
            {state === "pip" ? "Playing in floating window" : "Floating window closed"}
          </span>
          <div className="flex items-center gap-1.5">
            {state === "pip" && onReturnInline ? (
              <Button size="sm" variant="quiet" onPress={onReturnInline}>
                Dock here
              </Button>
            ) : null}
            {state === "pip-closed" && onOpenPip ? (
              <Button size="sm" variant="quiet" onPress={onOpenPip}>
                <Icon of={PictureInPicture2} size="sm" />
                Reopen floating window
              </Button>
            ) : null}
            <Button size="sm" variant="quiet" onPress={onOpenSplit}>
              <Icon of={Columns2} size="sm" />
              Split view
            </Button>
          </div>
        </div>
      ) : (
        <div className="h-full w-full rounded-card bg-[#0b0c0f]" />
      )}
    </div>
  );
}

export interface VideoSplitStageProps {
  anchorId: string;
  title: string;
  chapterTitle?: string | undefined;
  chapters?: readonly VideoChapterItem[] | undefined;
  positionSec: number;
  onSelectChapter?: ((seconds: number) => void) | undefined;
  onExitSplit: () => void;
  onClose: () => void;
  className?: string | undefined;
}

/**
 * Resizable side-by-side video stage (`SplitPanel`) for slide-heavy talks and lectures.
 * Gives the video up to `780px` width while preserving 100% full-height scrolling for the transcript,
 * and lists synchronized chapters underneath the 16:9 stage.
 */
export function VideoSplitStage({
  anchorId,
  title,
  chapterTitle,
  chapters,
  positionSec,
  onSelectChapter,
  onExitSplit,
  onClose,
  className,
}: VideoSplitStageProps) {
  let activeIndex = -1;
  if (chapters && chapters.length > 0) {
    for (let i = 0; i < chapters.length; i += 1) {
      if (chapters[i]!.startSec <= positionSec + 0.25) activeIndex = i;
      else break;
    }
  }

  return (
    <aside
      aria-label="Split video stage"
      className={cx("flex h-full min-h-0 flex-col bg-content-2", className)}
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-separator-soft px-3.5 select-none">
        <span className="truncate text-[12.5px] font-semibold text-label">Video</span>
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant="quiet"
            aria-label="Exit split video"
            onPress={onExitSplit}
          >
            <Icon of={PictureInPicture2} size="sm" />
            Inline
          </Button>
          <Button
            size="sm"
            variant="quiet"
            aria-label="Hide video (m)"
            onPress={onClose}
          >
            <Icon of={X} size="sm" />
          </Button>
        </div>
      </div>

      <div className="shrink-0 p-3.5 pb-2.5">
        <div
          id={anchorId}
          className="aspect-video w-full overflow-hidden rounded-card bg-[#0b0c0f] shadow-sm"
        />
      </div>

      <div className="px-4 pb-2.5">
        <p className="m-0 truncate text-[12.5px] font-medium text-label">
          {chapterTitle ?? title}
        </p>
      </div>

      {chapters && chapters.length > 0 ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="px-4 pb-1.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-label-3 select-none">
            Chapters
          </div>
          <div className="list-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-4">
            <div className="flex flex-col gap-0.5">
              {chapters.map((ch, idx) => {
                const active = idx === activeIndex;
                return (
                  <button
                    key={`${idx}-${ch.startSec}`}
                    type="button"
                    onClick={() => onSelectChapter?.(ch.startSec)}
                    className={cx(
                      "flex w-full cursor-default items-baseline gap-2.5 rounded-control border-0 px-2.5 py-1.5 text-left outline-none transition-colors duration-100 focus-visible:ring-[3px] focus-visible:ring-accent-ring",
                      active
                        ? "bg-accent-soft font-medium text-accent-text"
                        : "bg-transparent text-label-2 hover:bg-fill hover:text-label",
                    )}
                  >
                    <span className="shrink-0 font-mono text-[11px] tabular-nums opacity-80">
                      {formatMediaClock(ch.startSec)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px] leading-[17px]">
                      {ch.title}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}
    </aside>
  );
}

export interface VideoStageChromeProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  slotRef?: ((element: HTMLDivElement | null) => void) | undefined;
  slotId: string;
  mode: VideoStageDisplayMode;
  title?: string | undefined;
  playing?: boolean | undefined;
  pipZoomed?: boolean | undefined;
  pipPinned?: boolean | undefined;
  pipPassthrough?: boolean | undefined;
  interactingCursor?: string | undefined;
  onPipDragStart?: ((event: React.PointerEvent<HTMLDivElement>) => void) | undefined;
  onPipResizeStart?: ((handle: VideoResizeHandle, event: React.PointerEvent<HTMLDivElement>) => void) | undefined;
  onPipPointerLeave?: (() => void) | undefined;
  onTogglePlay?: (() => void) | undefined;
  onSkip?: ((deltaSeconds: number) => void) | undefined;
  onTogglePipZoom: () => void;
  onTogglePipPassthrough?: (() => void) | undefined;
  onToggleSplit: () => void;
  onPinPip?: (() => void) | undefined;
  onUnpinPip?: (() => void) | undefined;
  onClose: () => void;
}

const RESIZE_HANDLES: ReadonlyArray<{ handle: VideoResizeHandle; label: string; className: string }> = [
  { handle: "n", label: "Resize top edge", className: "inset-x-3.5 top-0 h-2 cursor-ns-resize" },
  { handle: "s", label: "Resize bottom edge", className: "inset-x-3.5 bottom-0 h-2 cursor-ns-resize" },
  { handle: "w", label: "Resize left edge", className: "inset-y-3.5 left-0 w-2 cursor-ew-resize" },
  { handle: "e", label: "Resize right edge", className: "inset-y-3.5 right-0 w-2 cursor-ew-resize" },
  { handle: "nw", label: "Resize top-left corner", className: "left-0 top-0 size-3.5 cursor-nwse-resize" },
  { handle: "ne", label: "Resize top-right corner", className: "right-0 top-0 size-3.5 cursor-nesw-resize" },
  { handle: "sw", label: "Resize bottom-left corner", className: "bottom-0 left-0 size-3.5 cursor-nesw-resize" },
  { handle: "se", label: "Resize bottom-right corner", className: "bottom-0 right-0 size-3.5 cursor-nwse-resize" },
];

/**
 * Single immutable DOM host for the live `<video>` / YouTube `<iframe>` inside `ReaderView`.
 * Keeps `<div key="slot" id={slotId}>` as child #0 across `hidden`, `inline`, `pip`, and `split`
 * modes so WebKit never detaches or reloads the underlying iframe.
 *
 * In `pip` mode, renders a frameless 16:9 floating window: drag from anywhere on the surface to
 * park at any free coordinate, hover to reveal playback and layout controls, and drag any edge or
 * corner to scale smoothly while preserving 16:9 aspect ratio.
 */
export function VideoStageChrome({
  containerRef,
  slotRef,
  slotId,
  mode,
  title,
  playing = false,
  pipZoomed = false,
  pipPinned = false,
  pipPassthrough = false,
  interactingCursor,
  onPipDragStart,
  onPipResizeStart,
  onPipPointerLeave,
  onTogglePlay,
  onSkip,
  onTogglePipZoom,
  onTogglePipPassthrough,
  onToggleSplit,
  onPinPip,
  onUnpinPip,
  onClose,
}: VideoStageChromeProps) {
  const isHidden = mode === "hidden";
  const isPip = mode === "pip";
  const isInline = mode === "inline";
  const interacting = Boolean(interactingCursor);

  return (
    <div
      ref={containerRef}
      role={isHidden ? undefined : "region"}
      aria-label={isHidden ? undefined : "Companion video"}
      aria-hidden={isHidden ? "true" : undefined}
      data-stage-mode={mode}
      onPointerLeave={isPip ? onPipPointerLeave : undefined}
      className={cx(
        "group/vstage absolute overflow-hidden rounded-card bg-[#0b0c0f]",
        isHidden && "pointer-events-none -left-[9999px] top-0 h-[200px] w-[356px] opacity-0",
        isPip && "z-30 shadow-window ring-1 ring-white/14",
        (isInline || mode === "split") && "z-[12] shadow-sm",
        !interacting && !isHidden && "transition-[width,height,border-radius,box-shadow] duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none",
      )}
    >
      <div key="slot" ref={slotRef} id={slotId} className="relative h-full w-full bg-[#0b0c0f]" />

      <div
        key="inline-actions"
        className={
          isInline
            ? "pointer-events-none absolute left-1/2 top-3 z-10 flex -translate-x-1/2 items-center gap-0.5 rounded-pill bg-black/60 p-0.5 opacity-0 ring-1 ring-white/14 backdrop-blur-md transition-opacity duration-(--duration-quick) group-hover/vstage:opacity-100 focus-within:opacity-100"
            : "hidden"
        }
      >
        {onPinPip ? (
          <Button
            size="sm"
            variant="quiet"
            aria-label="Float video in window"
            onPress={onPinPip}
            className="pointer-events-auto h-6 px-2 text-[11.5px] text-white/90 data-[hovered]:bg-white/16 data-[hovered]:text-white"
          >
            <Icon of={PictureInPicture2} size="sm" />
            Float
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="quiet"
          aria-label="Split video beside transcript"
          onPress={onToggleSplit}
          className="pointer-events-auto h-6 px-2 text-[11.5px] text-white/90 data-[hovered]:bg-white/16 data-[hovered]:text-white"
        >
          <Icon of={Columns2} size="sm" />
          Split
        </Button>
      </div>

      <div
        key="pip-chrome"
        className={isPip ? "pointer-events-none absolute inset-0 z-10 select-none" : "hidden"}
      >
        {!pipPassthrough ? (
          <div
            data-pip-drag-surface=""
            onPointerDown={onPipDragStart}
            onDoubleClick={onTogglePipZoom}
            className="pointer-events-auto absolute inset-0 cursor-grab active:cursor-grabbing"
          />
        ) : null}

        <div
          className={cx(
            "pointer-events-none absolute inset-0 z-10 flex flex-col justify-between p-2 transition-opacity duration-(--duration-quick)",
            interacting ? "opacity-0" : "opacity-0 group-hover/vstage:opacity-100 focus-within:opacity-100",
            !pipPassthrough && "bg-gradient-to-b from-black/65 via-transparent to-black/50",
          )}
        >
          <div className={cx("flex items-center gap-1.5", pipPassthrough ? "justify-center" : "justify-between")}>
            {!pipPassthrough ? (
              <span className="min-w-0 flex-1 truncate pl-1 text-[11.5px] font-medium text-white/90 drop-shadow-xs">
                {title ?? "Video"}
              </span>
            ) : null}
            <div
              onPointerDown={(e) => e.stopPropagation()}
              className="pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-pill bg-black/55 p-0.5 backdrop-blur-md"
            >
              {pipPinned && onUnpinPip ? (
                <Button
                  size="sm"
                  variant="quiet"
                  aria-label="Dock video in article"
                  onPress={onUnpinPip}
                  className="h-6 min-w-6 px-1.5 text-[11px] text-white/85 data-[hovered]:bg-white/15 data-[hovered]:text-white"
                >
                  Dock
                </Button>
              ) : null}
              {onTogglePipPassthrough ? (
                <Button
                  size="sm"
                  variant="quiet"
                  aria-label={pipPassthrough ? "Enable drag anywhere" : "Use embedded player controls"}
                  onPress={onTogglePipPassthrough}
                  className={cx(
                    "h-6 min-w-6 px-1 text-white/80 data-[hovered]:bg-white/15 data-[hovered]:text-white",
                    pipPassthrough && "bg-white/20 text-white",
                  )}
                >
                  <Icon of={SlidersHorizontal} size="sm" />
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="quiet"
                aria-label={pipZoomed ? "Compact floating video" : "Larger floating video"}
                onPress={onTogglePipZoom}
                className="h-6 min-w-6 px-1 text-white/80 data-[hovered]:bg-white/15 data-[hovered]:text-white"
              >
                <Icon of={pipZoomed ? Minimize2 : Maximize2} size="sm" />
              </Button>
              <Button
                size="sm"
                variant="quiet"
                aria-label="Split video beside transcript"
                onPress={onToggleSplit}
                className="h-6 min-w-6 px-1 text-white/80 data-[hovered]:bg-white/15 data-[hovered]:text-white"
              >
                <Icon of={Columns2} size="sm" />
              </Button>
              <Button
                size="sm"
                variant="quiet"
                aria-label="Hide video (m)"
                onPress={onClose}
                className="h-6 min-w-6 px-1 text-white/80 data-[hovered]:bg-white/15 data-[hovered]:text-white"
              >
                <Icon of={X} size="sm" />
              </Button>
            </div>
          </div>

          {!pipPassthrough && onTogglePlay ? (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              className="pointer-events-auto flex items-center gap-1.5 self-center rounded-pill bg-black/55 px-1.5 py-1 backdrop-blur-md"
            >
              {onSkip ? (
                <Button
                  size="sm"
                  variant="quiet"
                  aria-label="Skip back 10 seconds"
                  onPress={() => onSkip(-10)}
                  className="h-7 min-w-7 px-0 text-white/85 data-[hovered]:bg-white/15 data-[hovered]:text-white"
                >
                  <Icon of={RotateCcw} size="sm" />
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="quiet"
                aria-label={playing ? "Pause floating video" : "Play floating video"}
                onPress={onTogglePlay}
                className="h-7 min-w-7 px-0 text-white data-[hovered]:bg-white/18"
              >
                <Icon of={playing ? Pause : Play} size="sm" />
              </Button>
              {onSkip ? (
                <Button
                  size="sm"
                  variant="quiet"
                  aria-label="Skip forward 10 seconds"
                  onPress={() => onSkip(10)}
                  className="h-7 min-w-7 px-0 text-white/85 data-[hovered]:bg-white/15 data-[hovered]:text-white"
                >
                  <Icon of={RotateCw} size="sm" />
                </Button>
              ) : null}
            </div>
          ) : (
            <div />
          )}

          <div className="flex items-end justify-end">
            <span
              aria-hidden="true"
              className="block size-2.5 rounded-br-[3px] border-b-2 border-r-2 border-white/55"
            />
          </div>
        </div>

        {RESIZE_HANDLES.map(({ handle, label, className: handleCls }) => (
          <div
            key={handle}
            data-pip-resize={handle}
            aria-label={label}
            onPointerDown={(e) => {
              e.stopPropagation();
              onPipResizeStart?.(handle, e);
            }}
            className={cx("pointer-events-auto absolute z-20", handleCls)}
          />
        ))}
      </div>

      {interacting ? (
        <div
          key="gesture-shield"
          style={{ cursor: interactingCursor }}
          className="pointer-events-auto fixed inset-0 z-50"
        />
      ) : null}
    </div>
  );
}
