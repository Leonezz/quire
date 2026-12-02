import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, formatMediaClock } from "@read/ui";
import { MEDIA_SCHEME, PLAYER_SCHEME } from "../../shared/contracts";
import { isPreview, read } from "./api";
import { activeChapterOf, mediaStore, useMediaPlayback } from "./mediaStore";

export const VIDEO_DOCK_SLOT_ID = "quire-video-dock-slot";

function teardownVideoElement(el: HTMLVideoElement | null): void {
  if (!el) return;
  try {
    el.pause();
    el.removeAttribute("src");
    el.load();
  } catch {
    // Ignore detached / jsdom stub errors
  }
}

/**
 * Singleton companion video stage mounted at the root of `App`.
 * Renders into a single persistent `portalHost` DOM node that moves via `appendChild`
 * between `#quire-video-dock-slot` (when viewing the active video material) and an
 * offscreen parking container (when reading another article) so React never unmounts
 * or duplicates the underlying `<video>` / `AVPlayer` instance across article switches.
 */
export function YoutubeBridgeHost() {
  const playback = useMediaPlayback();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const parkingRef = useRef<HTMLDivElement | null>(null);
  const reparentingRef = useRef(false);
  const [portalHost] = useState<HTMLDivElement | null>(() => {
    if (typeof document === "undefined") return null;
    const el = document.createElement("div");
    el.className = "absolute inset-0 h-full w-full bg-[#0b0c0f]";
    return el;
  });
  const [youtubeConnected, setYoutubeConnected] = useState(false);
  const [playerBaseUrl, setPlayerBaseUrl] = useState<string | undefined>(undefined);
  const [settingsLoaded, setSettingsLoaded] = useState(isPreview);
  const [directStreamFallback, setDirectStreamFallback] = useState(false);
  const [preferIframeFallback, setPreferIframeFallback] = useState(false);
  const [bypassCache, setBypassCache] = useState(false);
  const [resolvedDirectSrc, setResolvedDirectSrc] = useState<{ key: string; src: string } | undefined>(undefined);
  const [videoBuffering, setVideoBuffering] = useState(false);
  const [cachingFallback, setCachingFallback] = useState(false);
  const [cacheError, setCacheError] = useState<string | undefined>(undefined);
  const autoCacheAttemptedRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (isPreview) return;
    let cancelled = false;
    const syncAuth = () => {
      read
        .getSettings()
        .then((s) => {
          if (cancelled) return;
          setYoutubeConnected(Boolean(s.youtubeConnected));
          setPlayerBaseUrl(s.youtubePlayerBaseUrl);
          setSettingsLoaded(true);
        })
        .catch(() => {
          if (!cancelled) setSettingsLoaded(true);
        });
    };
    syncAuth();
    const unsub = read.onLibraryChanged(syncAuth);
    return () => {
      cancelled = true;
      unsub();
    };
  }, [playback.materialId]);

  useEffect(() => {
    setDirectStreamFallback(false);
    setPreferIframeFallback(false);
    setBypassCache(false);
    setResolvedDirectSrc(undefined);
    setCachingFallback(false);
    setCacheError(undefined);
    autoCacheAttemptedRef.current = undefined;
  }, [playback.videoId, youtubeConnected]);

  useEffect(() => {
    if (playback.cachedVideo) {
      setPreferIframeFallback(false);
      setBypassCache(false);
      setCachingFallback(false);
      setCacheError(undefined);
    }
  }, [playback.cachedVideo]);

  const trimmedBase = playerBaseUrl?.replace(/\/+$/, "");
  const mediaBase = trimmedBase?.replace("://localhost:", "://127.0.0.1:");
  const streamPlanKey = playback.materialId
    ? `${playback.materialId}:${playback.cachedVideo && !bypassCache ? "cached" : bypassCache ? "nocache" : "auto"}`
    : undefined;

  // Pre-warm and resolve the exact `.m3u8` HLS or `.mp4` loopback URL as soon as a YouTube video reader opens
  // so Safari AVFoundation receives a direct `.m3u8` / `.mp4` path with zero 302 redirect ambiguity.
  useEffect(() => {
    if (
      isPreview ||
      !settingsLoaded ||
      !mediaBase ||
      !playback.materialId ||
      !streamPlanKey ||
      playback.mediaKind !== "video" ||
      playback.provider !== "youtube"
    ) {
      return;
    }
    let cancelled = false;
    const matId = playback.materialId;
    const nocacheSuffix = bypassCache ? "&nocache=1" : "";
    fetch(`${mediaBase}/prewarm/${matId}?kind=video${nocacheSuffix}`)
      .then(async (resp) => {
        const data = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          cached?: boolean;
          ext?: string;
          hls?: boolean;
          error?: string;
        };
        if (cancelled) return;
        if (data.ok) {
          const src = data.cached
            ? `${mediaBase}/media/${matId}.${data.ext || "mp4"}?kind=video&cached=1`
            : data.hls
              ? `${mediaBase}/hls/${matId}/index.m3u8?kind=video${nocacheSuffix}`
              : `${mediaBase}/media/${matId}.mp4?kind=video${nocacheSuffix}`;
          setResolvedDirectSrc({ key: streamPlanKey, src });
          setCacheError(undefined);
          return;
        }
        const errMsg = data.error || "Could not resolve YouTube video stream.";
        if (/install yt-dlp/i.test(errMsg) && !directStreamFallback) {
          setPreferIframeFallback(true);
          return;
        }
        setCacheError(errMsg);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : "Loopback media bridge unreachable.";
        void read.getSettings().then((s) => {
          if (!cancelled && s.youtubePlayerBaseUrl && s.youtubePlayerBaseUrl !== playerBaseUrl) {
            setPlayerBaseUrl(s.youtubePlayerBaseUrl);
          }
        }).catch(() => undefined);
        setCacheError(msg);
      });
    return () => {
      cancelled = true;
    };
  }, [
    bypassCache,
    directStreamFallback,
    mediaBase,
    playback.materialId,
    playback.mediaKind,
    playback.provider,
    playerBaseUrl,
    settingsLoaded,
    streamPlanKey,
  ]);

  const isYoutubeVideoLoaded = Boolean(
    playback.materialId &&
      playback.mediaKind === "video" &&
      playback.provider === "youtube",
  );
  const isVideoActive = Boolean(
    playback.materialId &&
      playback.mediaKind === "video" &&
      (playback.videoOpen || playback.playing),
  );
  const shouldDock = Boolean(
    isVideoActive &&
      playback.materialId &&
      playback.mountedReaderId === playback.materialId &&
      playback.videoSlotMaterialId === playback.materialId &&
      playback.videoSlotElement,
  );

  const bindVideoRef = useCallback((el: HTMLVideoElement | null) => {
    if (videoRef.current && videoRef.current !== el) {
      teardownVideoElement(videoRef.current);
    }
    videoRef.current = el;
  }, []);

  useEffect(() => () => {
    teardownVideoElement(videoRef.current);
    videoRef.current = null;
  }, []);

  useEffect(() => {
    if (!isVideoActive) {
      setVideoBuffering(false);
      teardownVideoElement(videoRef.current);
    }
  }, [isVideoActive]);

  // When signed in to YouTube (or cached / fallback), use native `<video>` over the loopback HLS/Range proxy directly
  // so stored Keychain cookies and SABR HLS streams work immediately without waiting on cookie-less WebKit cross-origin iframes.
  const useDirectVideo = Boolean(
    playback.cachedVideo ||
      directStreamFallback ||
      (youtubeConnected && Boolean(playerBaseUrl) && !preferIframeFallback),
  );

  const attemptVideoPlay = useCallback((el: HTMLVideoElement | null, requireLoadedSrc: boolean) => {
    if (!el) return;
    const hasSrc = Boolean(el.getAttribute("src"));
    if (hasSrc) setVideoBuffering(true);
    void el.play().catch((err: unknown) => {
      const name = err instanceof DOMException ? err.name : (err as { name?: string } | null)?.name;
      if (requireLoadedSrc && hasSrc && name === "NotAllowedError") {
        setVideoBuffering(false);
        mediaStore.reportExternalState(false, false);
      }
    });
  }, []);

  useEffect(() => {
    if (isPreview || !settingsLoaded || playback.provider !== "youtube") {
      mediaStore.bindExternalController(undefined);
      return;
    }

    if (useDirectVideo && isYoutubeVideoLoaded) {
      mediaStore.bindExternalController({
        unlockGesture: () => {
          const el = videoRef.current;
          if (el && el.paused) {
            void el.play().catch(() => undefined);
          }
        },
        play: () => {
          attemptVideoPlay(videoRef.current, true);
        },
        pause: () => {
          setVideoBuffering(false);
          videoRef.current?.pause();
        },
        seekTo: (sec) => {
          const el = videoRef.current;
          if (!el) return;
          try {
            el.currentTime = sec;
          } catch {
            // Ignore before metadata loads
          }
        },
        setPlaybackRate: (rate) => {
          const el = videoRef.current;
          if (el) el.playbackRate = rate;
        },
      });
      return () => mediaStore.bindExternalController(undefined);
    }

    if (!isVideoActive) {
      mediaStore.bindExternalController(undefined);
      return;
    }

    const postCmd = (cmd: string, value?: number) => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      win.postMessage({ quirePlayer: 1, cmd, ...(value !== undefined ? { value } : {}) }, "*");
    };

    mediaStore.bindExternalController({
      play: () => postCmd("play"),
      pause: () => postCmd("pause"),
      seekTo: (sec) => postCmd("seek", sec),
      setPlaybackRate: (rate) => postCmd("rate", rate),
    });

    let bridgeResponded = false;
    const hostWatchdog = window.setTimeout(() => {
      if (!bridgeResponded) {
        setDirectStreamFallback(true);
      }
    }, 9500);

    const onMessage = (ev: MessageEvent) => {
      const data = ev.data as Record<string, unknown> | null;
      if (!data || data.quirePlayer !== 1 || data.videoId !== playback.videoId) return;
      bridgeResponded = true;
      window.clearTimeout(hostWatchdog);
      if (data.event === "ready") {
        const snap = mediaStore.getState();
        postCmd("rate", snap.playbackSpeed);
        if (snap.positionSec > 0) postCmd("seek", snap.positionSec);
        if (snap.playing) postCmd("play");
      } else if (data.event === "time") {
        mediaStore.reportExternalProgress(
          Number(data.currentTime ?? 0),
          typeof data.duration === "number" ? data.duration : undefined,
        );
      } else if (data.event === "state") {
        if (typeof data.currentTime === "number") {
          mediaStore.reportExternalProgress(
            data.currentTime,
            typeof data.duration === "number" ? data.duration : undefined,
          );
        }
        mediaStore.reportExternalState(Boolean(data.playing), Boolean(data.ended));
      } else if (data.event === "error") {
        setDirectStreamFallback(true);
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.clearTimeout(hostWatchdog);
      window.removeEventListener("message", onMessage);
      mediaStore.bindExternalController(undefined);
    };
  }, [attemptVideoPlay, isVideoActive, isYoutubeVideoLoaded, playback.cachedVideo, playback.provider, playback.videoId, settingsLoaded, useDirectVideo]);

  const keepWarmVideoNode = !isPreview && settingsLoaded && isYoutubeVideoLoaded && useDirectVideo;
  const hasActiveStage = Boolean((isVideoActive || keepWarmVideoNode) && playback.materialId && settingsLoaded);

  useLayoutEffect(() => {
    if (!portalHost) return;
    if (!hasActiveStage) {
      teardownVideoElement(videoRef.current);
      portalHost.remove();
      return;
    }
    const target = shouldDock ? playback.videoSlotElement : parkingRef.current;
    if (target && portalHost.parentElement !== target) {
      reparentingRef.current = true;
      target.appendChild(portalHost);
      reparentingRef.current = false;
      const v = videoRef.current;
      if (v && mediaStore.getState().playing && v.paused) {
        void v.play().catch(() => undefined);
      }
    }
  }, [hasActiveStage, playback.videoSlotElement, portalHost, shouldDock]);

  const triggerCacheDownload = (materialId: string, forceClean = false) => {
    setCachingFallback(true);
    setCacheError(undefined);
    const cleanStep = forceClean
      ? read.removeMediaCache(materialId).catch(() => undefined)
      : Promise.resolve();
    void cleanStep
      .then(() => read.downloadMediaCache(materialId))
      .then(() => {
        setBypassCache(false);
        setCachingFallback(false);
        setCacheError(undefined);
      })
      .catch((err: unknown) => {
        setCachingFallback(false);
        const msg = err instanceof Error ? err.message : "Could not stream or cache this video.";
        if (/install yt-dlp/i.test(msg) && !directStreamFallback) {
          setPreferIframeFallback(true);
          return;
        }
        setCacheError(msg);
        mediaStore.reportExternalState(false, false);
      });
  };

  const chapter = activeChapterOf(playback.chapters, playback.positionSec)?.title;
  const authSuffix = youtubeConnected ? "?auth=1" : "";
  const playerSrc = playback.videoId
    ? trimmedBase
      ? `${trimmedBase}/youtube/${playback.videoId}${authSuffix}`
      : `${PLAYER_SCHEME}://youtube/${playback.videoId}${authSuffix}`
    : undefined;
  const activeDirectSrc = !mediaBase
    ? `${MEDIA_SCHEME}://stream/${playback.materialId}${playback.cachedVideo ? "?cached=1" : ""}`
    : resolvedDirectSrc && resolvedDirectSrc.key === streamPlanKey
      ? resolvedDirectSrc.src
      : undefined;
  const cacheProg = playback.cacheProgress;
  const cachePct =
    playback.materialId &&
    cacheProg &&
    cacheProg.materialId === playback.materialId &&
    cacheProg.totalBytes &&
    cacheProg.totalBytes > 0
      ? Math.round((cacheProg.downloadedBytes / cacheProg.totalBytes) * 100)
      : undefined;

  const effectiveVideoSrc = isVideoActive ? activeDirectSrc : undefined;

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !effectiveVideoSrc) return;
    if (mediaStore.getState().playing && el.paused) {
      attemptVideoPlay(el, true);
    }
  }, [attemptVideoPlay, effectiveVideoSrc]);

  const showLoadingSpinner = Boolean(
    isVideoActive &&
      playback.playing &&
      (!effectiveVideoSrc || videoBuffering) &&
      !cachingFallback &&
      !cacheError,
  );

  const stage = !hasActiveStage ? null : isPreview ? (
    <div className="absolute inset-0 flex h-full w-full flex-col items-center justify-center gap-1 bg-[#0b0c0f] px-4 text-center text-white/85 select-none">
      <span className="font-mono text-[13px] tabular-nums">{formatMediaClock(playback.positionSec)}</span>
      {chapter ? <span className="max-w-full truncate text-[11.5px] text-white/65">{chapter}</span> : null}
    </div>
  ) : useDirectVideo ? (
    <div className="absolute inset-0 h-full w-full bg-[#0b0c0f]">
      <video
        key="quire-direct-video"
        ref={bindVideoRef}
        src={effectiveVideoSrc}
        controls={playback.videoNativeControls}
        data-custom-chrome={playback.videoNativeControls ? undefined : "true"}
        playsInline
        preload="auto"
        onLoadStart={() => {
          if (mediaStore.getState().playing) setVideoBuffering(true);
        }}
        onWaiting={() => {
          if (mediaStore.getState().playing) setVideoBuffering(true);
        }}
        onCanPlay={(e) => {
          setVideoBuffering(false);
          if (mediaStore.getState().playing && e.currentTarget.paused) {
            attemptVideoPlay(e.currentTarget, true);
          }
        }}
        onPlaying={() => {
          setVideoBuffering(false);
          mediaStore.reportExternalState(true, false);
        }}
        onLoadedMetadata={(e) => {
          setCacheError(undefined);
          const snap = mediaStore.getState();
          if (snap.positionSec > 0) {
            try {
              e.currentTarget.currentTime = snap.positionSec;
            } catch {
              // Ignore before seekable range settles
            }
          }
          e.currentTarget.playbackRate = snap.playbackSpeed;
          if (snap.playing) attemptVideoPlay(e.currentTarget, true);
        }}
        onTimeUpdate={(e) => {
          if (!e.currentTarget.paused) setVideoBuffering(false);
          mediaStore.reportExternalProgress(e.currentTarget.currentTime, e.currentTarget.duration);
        }}
        onPlay={() => mediaStore.reportExternalState(true, false)}
        onPause={(e) => {
          if (reparentingRef.current || e.currentTarget.readyState === 0) return;
          setVideoBuffering(false);
          mediaStore.reportExternalState(false, false);
        }}
        onEnded={() => {
          setVideoBuffering(false);
          mediaStore.reportExternalState(false, true);
        }}
        onError={(e) => {
          if (!effectiveVideoSrc) return;
          setVideoBuffering(false);
          const id = playback.materialId;
          if (!id) return;
          const mediaErr = e.currentTarget.error;
          const errDetail = `code=${mediaErr?.code ?? "?"} msg=${mediaErr?.message || "none"} src=${effectiveVideoSrc}`;
          if (mediaBase) {
            void fetch(`${mediaBase}/diag?err=${encodeURIComponent(errDetail)}`).catch(() => undefined);
          }
          if (playback.cachedVideo && !bypassCache) {
            void read.removeMediaCache(id).catch(() => undefined);
            setBypassCache(true);
            return;
          }
          if (autoCacheAttemptedRef.current !== id) {
            autoCacheAttemptedRef.current = id;
            triggerCacheDownload(id, true);
            return;
          }
          if (!cachingFallback) {
            setCacheError(`Video playback failed (${mediaErr?.message || `MediaError ${mediaErr?.code ?? ""}`}).`);
            mediaStore.reportExternalState(false, false);
          }
        }}
        className="absolute inset-0 h-full w-full object-contain"
      />
      {showLoadingSpinner ? (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/35 text-[12px] text-white/80 select-none">
          <span
            aria-hidden="true"
            className="block size-6 animate-spin rounded-full border-2 border-white/25 border-t-white/90 motion-reduce:animate-none"
          />
          <span>Loading video…</span>
        </div>
      ) : null}
      {cachingFallback || cacheError ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#0b0c0f]/95 px-5 text-center text-white/90">
          <p className="m-0 max-w-[340px] text-[12.5px] leading-[1.45] text-white/80">
            {cachingFallback
              ? `Preparing local video stream${cachePct !== undefined ? ` (${cachePct}%)` : ""}…`
              : cacheError}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {!cachingFallback ? (
              <Button
                size="sm"
                variant="primary"
                onPress={() => {
                  const id = playback.materialId;
                  if (id) triggerCacheDownload(id, true);
                }}
              >
                Retry local stream
              </Button>
            ) : null}
            {playback.videoId ? (
              <a
                href={`https://www.youtube.com/watch?v=${playback.videoId}&t=${Math.floor(playback.positionSec)}s`}
                target="_blank"
                rel="noreferrer"
                className="text-[12px] font-medium text-white/75 underline underline-offset-3 hover:text-white"
              >
                Open on YouTube ↗
              </a>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  ) : playerSrc ? (
    <div className="absolute inset-0 h-full w-full bg-[#0b0c0f]">
      <iframe
        ref={iframeRef}
        title="Companion video player"
        src={playerSrc}
        referrerPolicy="strict-origin-when-cross-origin"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
        allowFullScreen
        className="absolute inset-0 h-full w-full border-0"
      />
    </div>
  ) : null;

  return (
    <>
      <div
        ref={parkingRef}
        aria-hidden="true"
        className="pointer-events-none fixed -left-[9999px] top-0 h-[200px] w-[356px] overflow-hidden opacity-0"
      />
      {stage && portalHost ? createPortal(stage, portalHost) : null}
    </>
  );
}
