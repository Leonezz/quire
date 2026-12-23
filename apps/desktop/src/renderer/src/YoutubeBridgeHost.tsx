import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MEDIA_SCHEME, type YoutubeStageBounds } from "../../shared/contracts";
import { isPreview, read } from "./api";
import { createLogger } from "./logger";
import { mediaStore, useMediaPlayback } from "./mediaStore";

const log = createLogger("yt-stage");

export const VIDEO_DOCK_SLOT_ID = "quire-video-dock-slot";

const MIN_VISIBLE_PX = 24;

function hasActiveModalScrim(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.querySelector(
      '.t-scrim, [data-drawer]:not([data-drawer="video-stage"]), dialog[open]',
    ) !== null
  );
}

function measureClampedSlotBounds(slotEl: HTMLElement | null): {
  bounds: YoutubeStageBounds | undefined;
  stageMode: string;
} {
  if (!slotEl) return { bounds: undefined, stageMode: "hidden" };
  const stageEl = slotEl.closest<HTMLElement>("[data-stage-mode]");
  const stageMode = stageEl?.getAttribute("data-stage-mode") ?? "inline";
  if (stageMode === "hidden") {
    return { bounds: undefined, stageMode };
  }

  const raw = slotEl.getBoundingClientRect();
  if (raw.width < MIN_VISIBLE_PX || raw.height < MIN_VISIBLE_PX) {
    return { bounds: undefined, stageMode };
  }

  // Clamp against `bodyAreaRef` (parent of `VideoStageChrome`, positioned directly below the 52px
  // `ReaderToolbar` and to the right of `AppSidebar`) so the native child `WKWebView` never overlaps
  // the toolbar, sidebar, or window edges when scrolling or sliding panels.
  const clipParent = stageEl?.parentElement;
  const clip = clipParent?.getBoundingClientRect();
  if (clip && clip.width > 0 && clip.height > 0) {
    const left = Math.max(raw.left, clip.left);
    const top = Math.max(raw.top, clip.top);
    const right = Math.min(raw.right, clip.right);
    const bottom = Math.min(raw.bottom, clip.bottom);
    const width = Math.round(right - left);
    const height = Math.round(bottom - top);
    if (width < MIN_VISIBLE_PX || height < MIN_VISIBLE_PX) {
      return { bounds: undefined, stageMode };
    }
    return {
      bounds: {
        x: Math.round(left),
        y: Math.round(top),
        width,
        height,
      },
      stageMode,
    };
  }

  return {
    bounds: {
      x: Math.round(raw.left),
      y: Math.round(raw.top),
      width: Math.round(raw.width),
      height: Math.round(raw.height),
    },
    stageMode,
  };
}

/**
 * Singleton host bridging `mediaStore` to Tauri's native first-party YouTube child `Webview`
 * (`youtube-stage`) for YouTube videos, with a direct `<video>` fallback for non-YouTube video streams.
 *
 * - Keeps one native `WKWebView` alive across article switches (`visible: false` while browsing
 *   another article so background audio continues uninterrupted in `NowPlayingBar`).
 * - Automatically hides `youtube-stage` whenever any modal sheet (`.t-scrim`) opens so HTML modals
 *   are never occluded by the native `NSView`.
 */
export function YoutubeBridgeHost() {
  const playback = useMediaPlayback();
  const [modalOccluded, setModalOccluded] = useState<boolean>(false);
  const modalOccludedRef = useRef<boolean>(modalOccluded);
  modalOccludedRef.current = modalOccluded;

  const syncedVideoIdRef = useRef<string | undefined>(undefined);
  const lastSyncKeyRef = useRef<string>("");
  const seekGuardRef = useRef<{ targetSec: number; untilMs: number } | null>(null);
  const playIntentUntilRef = useRef<number>(0);
  const directVideoRef = useRef<HTMLVideoElement | null>(null);

  const isYoutube = !isPreview && playback.provider === "youtube" && Boolean(playback.videoId);
  const activeStageVideoId =
    isYoutube && (playback.videoOpen || playback.playing || playback.backgroundSession)
      ? playback.videoId
      : undefined;

  const isDirectVideo =
    !isPreview &&
    playback.mediaKind === "video" &&
    playback.provider !== "youtube" &&
    Boolean(playback.materialId);

  // Watch `document.body` for React Aria `.t-scrim` modals, responsive `[data-drawer]` overlays, and native `<dialog open>` only while a stage video is active.
  useEffect(() => {
    if (!activeStageVideoId) {
      setModalOccluded(false);
      return;
    }
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const check = () => {
      const next = hasActiveModalScrim();
      setModalOccluded((prev) => (prev === next ? prev : next));
    };
    check();
    const obs = new MutationObserver(check);
    obs.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "open", "data-drawer"],
    });
    return () => obs.disconnect();
  }, [activeStageVideoId]);

  const syncYoutubeStageNow = useCallback(
    (force = false) => {
      if (isPreview) return;
      const cur = mediaStore.getState();
      const vid =
        cur.provider === "youtube" &&
        cur.videoId &&
        (cur.videoOpen || cur.playing || cur.backgroundSession)
          ? cur.videoId
          : undefined;

      if (!vid) {
        if (syncedVideoIdRef.current !== undefined || lastSyncKeyRef.current !== "none") {
          syncedVideoIdRef.current = undefined;
          lastSyncKeyRef.current = "none";
          void read.youtubeStageSync({ visible: false }).catch((err: unknown) => {
            log.warn("youtubeStageSync stop failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        return;
      }

      const canDock =
        !modalOccludedRef.current &&
        cur.videoOpen &&
        cur.mountedReaderId === cur.materialId &&
        cur.videoSlotMaterialId === cur.materialId &&
        cur.videoSlotElement !== null;

      const { bounds } = canDock
        ? measureClampedSlotBounds(cur.videoSlotElement)
        : { bounds: undefined };
      const visible = Boolean(canDock && bounds);

      const isNewVideo = syncedVideoIdRef.current !== vid;
      const syncKey = visible && bounds
        ? `${vid}:1:${bounds.x},${bounds.y},${bounds.width},${bounds.height}`
        : `${vid}:0`;

      if (!force && !isNewVideo && syncKey === lastSyncKeyRef.current) {
        return;
      }
      lastSyncKeyRef.current = syncKey;
      syncedVideoIdRef.current = vid;

      void read
        .youtubeStageSync({
          videoId: vid,
          visible,
          ...(bounds ? { bounds } : {}),
          ...(isNewVideo
            ? {
                startSec: cur.positionSec,
                playbackRate: cur.playbackSpeed,
                autoplay: cur.playing,
              }
            : {}),
        })
        .catch((err: unknown) => {
          log.warn("youtubeStageSync failed", {
            videoId: vid,
            visible,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    },
    [],
  );

  // Subscribe to native stage telemetry (`youtube:stage-state`)
  useEffect(() => {
    if (isPreview) return;
    return read.onYoutubeStageState((telemetry) => {
      const cur = mediaStore.getState();
      if (cur.provider !== "youtube" || !cur.materialId) return;
      if (telemetry.videoId && cur.videoId && telemetry.videoId !== cur.videoId) return;

      if (telemetry.event === "error" && telemetry.error) {
        log.warn("youtube stage reported error", {
          materialId: cur.materialId,
          videoId: telemetry.videoId,
          error: telemetry.error,
        });
        return;
      }

      const now = performance.now();
      if (!telemetry.adShowing && typeof telemetry.currentTime === "number" && Number.isFinite(telemetry.currentTime)) {
        const guard = seekGuardRef.current;
        if (guard) {
          if (Math.abs(telemetry.currentTime - guard.targetSec) <= 3 || now >= guard.untilMs) {
            seekGuardRef.current = null;
            mediaStore.reportExternalProgress(telemetry.currentTime, telemetry.duration);
          } else if (typeof telemetry.duration === "number" && telemetry.duration > 0 && cur.durationSec === 0) {
            mediaStore.reportExternalProgress(cur.positionSec, telemetry.duration);
          }
        } else {
          mediaStore.reportExternalProgress(telemetry.currentTime, telemetry.duration);
        }
      }

      if (telemetry.event === "state" && typeof telemetry.playing === "boolean") {
        if (!telemetry.playing && !telemetry.ended && now < playIntentUntilRef.current) {
          return;
        }
        if (telemetry.playing) {
          playIntentUntilRef.current = 0;
        }
        mediaStore.reportExternalState(telemetry.playing, Boolean(telemetry.ended));
      } else if (telemetry.event === "time" && telemetry.playing === true && !cur.playing) {
        mediaStore.reportExternalState(true, false);
      }
    });
  }, []);

  // Bind `ExternalMediaController` when active material uses YouTube or direct video
  useEffect(() => {
    if (isPreview) return;

    if (playback.provider === "youtube") {
      mediaStore.bindExternalController({
        play: () => {
          playIntentUntilRef.current = performance.now() + 800;
          const cur = mediaStore.getState();
          if (cur.videoId && syncedVideoIdRef.current !== cur.videoId) {
            syncYoutubeStageNow(true);
            return;
          }
          void read.youtubeStageCommand("play").catch(() => undefined);
        },
        pause: () => {
          playIntentUntilRef.current = 0;
          if (!syncedVideoIdRef.current) return;
          void read.youtubeStageCommand("pause").catch(() => undefined);
        },
        seekTo: (sec) => {
          seekGuardRef.current = { targetSec: sec, untilMs: performance.now() + 900 };
          const cur = mediaStore.getState();
          if (!cur.videoId || syncedVideoIdRef.current !== cur.videoId) return;
          void read.youtubeStageCommand("seek", sec).catch(() => undefined);
        },
        setPlaybackRate: (rate) => {
          const cur = mediaStore.getState();
          if (!cur.videoId || syncedVideoIdRef.current !== cur.videoId) return;
          void read.youtubeStageCommand("rate", rate).catch(() => undefined);
        },
        onSlotDetaching: () => {
          if (syncedVideoIdRef.current) {
            lastSyncKeyRef.current = `${syncedVideoIdRef.current}:0`;
            void read
              .youtubeStageSync({ videoId: syncedVideoIdRef.current, visible: false })
              .catch(() => undefined);
          }
        },
      });
      return () => {
        mediaStore.bindExternalController(undefined);
      };
    }

    if (isDirectVideo) {
      mediaStore.bindExternalController({
        play: () => {
          const el = directVideoRef.current;
          if (el) void el.play().catch(() => undefined);
        },
        pause: () => {
          directVideoRef.current?.pause();
        },
        seekTo: (sec) => {
          const el = directVideoRef.current;
          if (el && el.readyState >= 1) el.currentTime = sec;
        },
        setPlaybackRate: (rate) => {
          const el = directVideoRef.current;
          if (el) el.playbackRate = rate;
        },
      });
      return () => {
        mediaStore.bindExternalController(undefined);
      };
    }

    return undefined;
  }, [isDirectVideo, playback.materialId, playback.provider, syncYoutubeStageNow]);

  // Synchronize child `WKWebView` geometry & visibility on state, scroll, resize, and drag/resize style updates
  useEffect(() => {
    if (isPreview) return;
    syncYoutubeStageNow();

    const slotEl = playback.videoSlotElement;
    if (!activeStageVideoId || !slotEl) return;

    let rafId = 0;
    const scheduleSync = () => {
      if (rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncYoutubeStageNow();
      });
    };

    const stageEl = slotEl.closest<HTMLElement>("[data-stage-mode]");
    const areaEl = stageEl?.parentElement;
    const vpEl = areaEl?.querySelector<HTMLElement>(".reader-viewport");

    vpEl?.addEventListener("scroll", scheduleSync, { passive: true });
    window.addEventListener("resize", scheduleSync, { passive: true });

    let resizeObs: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      resizeObs = new ResizeObserver(scheduleSync);
      resizeObs.observe(slotEl);
      if (stageEl) resizeObs.observe(stageEl);
      if (areaEl) resizeObs.observe(areaEl);
    }

    let styleObs: MutationObserver | undefined;
    if (stageEl && typeof MutationObserver !== "undefined") {
      styleObs = new MutationObserver(scheduleSync);
      styleObs.observe(stageEl, {
        attributes: true,
        attributeFilter: ["style", "data-stage-mode"],
      });
    }

    scheduleSync();

    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      vpEl?.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      resizeObs?.disconnect();
      styleObs?.disconnect();
    };
  }, [
    activeStageVideoId,
    modalOccluded,
    playback.mountedReaderId,
    playback.pipGeometry,
    playback.playing,
    playback.videoLayout,
    playback.videoOpen,
    playback.videoSlotElement,
    playback.videoSlotMaterialId,
    syncYoutubeStageNow,
  ]);

  // Ensure native stage hides cleanly on unmount
  useEffect(() => {
    if (isPreview) return;
    return () => {
      void read.youtubeStageSync({ visible: false }).catch(() => undefined);
    };
  }, []);

  if (
    isDirectVideo &&
    playback.videoOpen &&
    playback.mountedReaderId === playback.materialId &&
    playback.videoSlotMaterialId === playback.materialId &&
    playback.videoSlotElement
  ) {
    return createPortal(
      <video
        ref={directVideoRef}
        src={`${MEDIA_SCHEME}://stream/${playback.materialId}`}
        controls
        playsInline
        className="h-full w-full bg-black object-contain"
        onTimeUpdate={(e) => {
          const el = e.currentTarget;
          mediaStore.reportExternalProgress(
            el.currentTime,
            Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined,
          );
        }}
        onPlay={() => mediaStore.reportExternalState(true, false)}
        onPause={(e) => {
          if (!e.currentTarget.ended) mediaStore.reportExternalState(false, false);
        }}
        onEnded={() => mediaStore.reportExternalState(false, true)}
      />,
      playback.videoSlotElement,
    );
  }

  return null;
}
