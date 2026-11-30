import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, formatMediaClock } from "@read/ui";
import { MEDIA_SCHEME, PLAYER_SCHEME } from "../../shared/contracts";
import { isPreview, read } from "./api";
import { activeChapterOf, mediaStore, useMediaPlayback } from "./mediaStore";

export const VIDEO_DOCK_SLOT_ID = "quire-video-dock-slot";

/**
 * Singleton companion video stage mounted at the root of `App`.
 * When `videoOpen` is active on the mounted video material, portals the live `<video>` or
 * loopback HTTP YouTube bridge frame (`http://localhost:<port>/youtube/<videoId>`) into
 * `#quire-video-dock-slot`; when collapsed or browsing another scope, keeps the active
 * session alive offscreen so audio never drops.
 */
export function YoutubeBridgeHost() {
  const playback = useMediaPlayback();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [dockTarget, setDockTarget] = useState<HTMLElement | null>(null);
  const [youtubeConnected, setYoutubeConnected] = useState(false);
  const [playerBaseUrl, setPlayerBaseUrl] = useState<string | undefined>(undefined);
  const [settingsLoaded, setSettingsLoaded] = useState(isPreview);
  const [embedError, setEmbedError] = useState<{ videoId: string; code: number | string } | undefined>(undefined);
  const [cachingFallback, setCachingFallback] = useState(false);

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
  }, []);

  useEffect(() => {
    setEmbedError(undefined);
    setCachingFallback(false);
  }, [playback.videoId, playback.cachedVideo, youtubeConnected]);

  const isVideoActive = Boolean(
    playback.materialId &&
      playback.mediaKind === "video" &&
      (playback.videoOpen || playback.playing),
  );
  const shouldDock = Boolean(
    playback.materialId &&
      playback.mountedReaderId === playback.materialId &&
      playback.videoOpen,
  );

  useEffect(() => {
    if (!shouldDock || typeof document === "undefined") {
      setDockTarget(null);
      return;
    }
    const syncSlot = () => {
      setDockTarget(document.getElementById(VIDEO_DOCK_SLOT_ID));
    };
    syncSlot();
    const raf = requestAnimationFrame(syncSlot);
    return () => cancelAnimationFrame(raf);
  }, [shouldDock, playback.materialId, playback.videoOpen]);

  useEffect(() => {
    if (isPreview || !isVideoActive || playback.provider !== "youtube") {
      mediaStore.bindExternalController(undefined);
      return;
    }

    if (playback.cachedVideo) {
      const el = videoRef.current;
      if (!el) return;
      mediaStore.bindExternalController({
        play: () => {
          void el.play().catch(() => undefined);
        },
        pause: () => el.pause(),
        seekTo: (sec) => {
          try {
            el.currentTime = sec;
          } catch {
            // Ignore before metadata loads
          }
        },
        setPlaybackRate: (rate) => {
          el.playbackRate = rate;
        },
      });
      return () => mediaStore.bindExternalController(undefined);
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

    const onMessage = (ev: MessageEvent) => {
      const data = ev.data as Record<string, unknown> | null;
      if (!data || data.quirePlayer !== 1 || data.videoId !== playback.videoId) return;
      if (data.event === "ready") {
        setEmbedError(undefined);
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
        if (Boolean(data.playing)) setEmbedError(undefined);
        if (typeof data.currentTime === "number") {
          mediaStore.reportExternalProgress(
            data.currentTime,
            typeof data.duration === "number" ? data.duration : undefined,
          );
        }
        mediaStore.reportExternalState(Boolean(data.playing), Boolean(data.ended));
      } else if (data.event === "error") {
        const code =
          typeof data.code === "number" || typeof data.code === "string"
            ? data.code
            : "UNKNOWN";
        setEmbedError({ videoId: String(data.videoId), code });
        mediaStore.reportExternalState(false, false);
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      mediaStore.bindExternalController(undefined);
    };
  }, [isVideoActive, playback.provider, playback.videoId, playback.cachedVideo]);

  if (!isVideoActive || !playback.materialId || !settingsLoaded) return null;

  const chapter = activeChapterOf(playback.chapters, playback.positionSec)?.title;
  const authSuffix = youtubeConnected ? "?auth=1" : "";
  const playerSrc = playback.videoId
    ? playerBaseUrl
      ? `${playerBaseUrl.replace(/\/+$/, "")}/youtube/${playback.videoId}${authSuffix}`
      : `${PLAYER_SCHEME}://youtube/${playback.videoId}${authSuffix}`
    : undefined;
  const activeEmbedError =
    !playback.cachedVideo && playback.videoId && embedError?.videoId === playback.videoId
      ? embedError
      : undefined;

  const stage = isPreview ? (
    <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-[#0b0c0f] px-4 text-center text-white/85 select-none">
      <span className="font-mono text-[13px] tabular-nums">{formatMediaClock(playback.positionSec)}</span>
      {chapter ? <span className="max-w-full truncate text-[11.5px] text-white/65">{chapter}</span> : null}
    </div>
  ) : playback.cachedVideo ? (
    <video
      ref={videoRef}
      src={`${MEDIA_SCHEME}://stream/${playback.materialId}`}
      controls
      playsInline
      onLoadedMetadata={(e) => {
        const snap = mediaStore.getState();
        if (snap.positionSec > 0) {
          try {
            e.currentTarget.currentTime = snap.positionSec;
          } catch {
            // Ignore before seekable range settles
          }
        }
        e.currentTarget.playbackRate = snap.playbackSpeed;
        if (snap.playing) void e.currentTarget.play().catch(() => undefined);
      }}
      onTimeUpdate={(e) => mediaStore.reportExternalProgress(e.currentTarget.currentTime, e.currentTarget.duration)}
      onPlay={() => mediaStore.reportExternalState(true, false)}
      onPause={() => mediaStore.reportExternalState(false, false)}
      onEnded={() => mediaStore.reportExternalState(false, true)}
      className="h-full w-full object-contain"
    />
  ) : playerSrc ? (
    <div className="relative h-full w-full bg-[#0b0c0f]">
      <iframe
        ref={iframeRef}
        title="Companion video player"
        src={playerSrc}
        referrerPolicy="strict-origin-when-cross-origin"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
        allowFullScreen
        className="h-full w-full border-0"
      />
      {activeEmbedError ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#0b0c0f]/95 px-5 text-center text-white/90">
          <p className="m-0 max-w-[320px] text-[12.5px] leading-[1.45] text-white/80">
            {activeEmbedError.code === 101 || activeEmbedError.code === 150
              ? "The uploader disabled embedded playback for this video."
              : `YouTube embedded player error (${String(activeEmbedError.code)}).`}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              size="sm"
              variant="primary"
              isDisabled={cachingFallback}
              onPress={() => {
                const id = playback.materialId;
                if (!id) return;
                setCachingFallback(true);
                read
                  .downloadMediaCache(id)
                  .then(() => {
                    setCachingFallback(false);
                    setEmbedError(undefined);
                  })
                  .catch(() => {
                    setCachingFallback(false);
                  });
              }}
            >
              {cachingFallback ? "Caching video…" : "Stream locally"}
            </Button>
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
  ) : null;

  if (!stage) return null;
  if (dockTarget) return createPortal(stage, dockTarget);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed -left-[9999px] top-0 h-px w-px overflow-hidden opacity-0"
    >
      {stage}
    </div>
  );
}
