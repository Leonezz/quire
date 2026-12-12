import { useSyncExternalStore } from "react";
import type { VideoStageLayout } from "@read/ui";
import { MEDIA_SCHEME, type MaterialRecord, type MediaCacheProgress, type NormalizedMediaChapter } from "../../shared/contracts";
import { isPreview, read } from "./api";
import { hostLabel } from "./ArtifactLineage";
import { createLogger } from "./logger";
import { FINISHED_MEDIA_THRESHOLD, rememberReadingProgress, undoReadingFinish } from "./readingProgress";

const log = createLogger("media-store");

export interface ExternalMediaController {
  play: () => void;
  pause: () => void;
  seekTo: (seconds: number) => void;
  setPlaybackRate: (speed: number) => void;
  unlockGesture?: () => void;
  onSlotDetaching?: (ownerMaterialId: string) => void;
}

export interface VideoPipGeometry {
  /** Normalized `[0..1]` horizontal ratio across free travel space (`undefined` = default bottom-right). */
  xRatio: number | undefined;
  /** Normalized `[0..1]` vertical ratio across free travel space (`undefined` = default bottom-right above player). */
  yRatio: number | undefined;
  /** Preferred floating window width in CSS pixels (`[220..780]`). */
  width: number;
}

export const PIP_MIN_WIDTH = 220;
export const PIP_MAX_WIDTH = 780;
export const PIP_DEFAULT_WIDTH = 336;
export const PIP_ZOOMED_WIDTH = 512;

export interface MediaPlaybackSnapshot {
  materialId: string | undefined;
  mountedReaderId: string | undefined;
  title: string;
  subtitle: string;
  mediaKind: "audio" | "video";
  provider: "podcast" | "youtube" | "web";
  videoId: string | undefined;
  cachedVideo: boolean;
  videoOpen: boolean;
  videoDismissed: boolean;
  videoLayout: VideoStageLayout;
  videoSlotElement: HTMLElement | null;
  videoSlotMaterialId: string | undefined;
  videoNativeControls: boolean;
  pipGeometry: VideoPipGeometry;
  playing: boolean;
  backgroundSession: boolean;
  positionSec: number;
  durationSec: number;
  playbackSpeed: number;
  following: boolean;
  chapters: readonly NormalizedMediaChapter[];
  snippetEndSec: number | undefined;
  cacheProgress: MediaCacheProgress | undefined;
  error: undefined | string;
}

const PIP_PREFS_KEY = "read:video-pip-v2";

function clampPipWidth(width: number): number {
  if (!Number.isFinite(width)) return PIP_DEFAULT_WIDTH;
  return Math.round(Math.min(PIP_MAX_WIDTH, Math.max(PIP_MIN_WIDTH, width)));
}

function clampRatio(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val)
    ? Math.min(1, Math.max(0, val))
    : undefined;
}

function loadPipGeometry(): VideoPipGeometry {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(PIP_PREFS_KEY) : null;
    if (!raw) return { xRatio: undefined, yRatio: undefined, width: PIP_DEFAULT_WIDTH };
    const parsed = JSON.parse(raw) as { xRatio?: unknown; yRatio?: unknown; width?: unknown };
    return {
      xRatio: clampRatio(parsed.xRatio),
      yRatio: clampRatio(parsed.yRatio),
      width: typeof parsed.width === "number" ? clampPipWidth(parsed.width) : PIP_DEFAULT_WIDTH,
    };
  } catch {
    return { xRatio: undefined, yRatio: undefined, width: PIP_DEFAULT_WIDTH };
  }
}

function savePipGeometry(geo: VideoPipGeometry): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PIP_PREFS_KEY, JSON.stringify(geo));
    }
  } catch {
    // Ignore storage quota or private mode
  }
}

const INITIAL_STATE: MediaPlaybackSnapshot = {
  materialId: undefined,
  mountedReaderId: undefined,
  title: "",
  subtitle: "",
  mediaKind: "audio",
  provider: "podcast",
  videoId: undefined,
  cachedVideo: false,
  videoOpen: false,
  videoDismissed: false,
  videoLayout: "inline-pip",
  videoSlotElement: null,
  videoSlotMaterialId: undefined,
  videoNativeControls: true,
  pipGeometry: { xRatio: undefined, yRatio: undefined, width: PIP_DEFAULT_WIDTH },
  playing: false,
  backgroundSession: false,
  positionSec: 0,
  durationSec: 0,
  playbackSpeed: 1,
  following: true,
  chapters: [],
  snippetEndSec: undefined,
  cacheProgress: undefined,
  error: undefined,
};

const SAVE_THROTTLE_MS = 5000;

/** Current chapter whose `startSec <= positionSec`. */
export function activeChapterOf(
  chapters: readonly NormalizedMediaChapter[] | undefined,
  positionSec: number,
): NormalizedMediaChapter | undefined {
  if (!chapters || chapters.length === 0) return undefined;
  let active: NormalizedMediaChapter | undefined;
  for (const ch of chapters) {
    if (ch.startSec <= positionSec + 0.25) active = ch;
    else break;
  }
  return active;
}

export function createMediaStore() {
  let state: MediaPlaybackSnapshot = {
    ...INITIAL_STATE,
    pipGeometry: loadPipGeometry(),
  };
  const listeners = new Set<() => void>();
  let audio: HTMLAudioElement | undefined;
  let externalCtrl: ExternalMediaController | undefined;
  let previewTimer: ReturnType<typeof setInterval> | undefined;
  let lastSavedAt = 0;
  let unsubscribeCache: (() => void) | undefined;
  const hydratedSpeeds = new Map<string, number>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const setState = (patch: Partial<MediaPlaybackSnapshot>) => {
    state = { ...state, ...patch };
    emit();
  };

  const usesExternalBridge = (): boolean => !isPreview && (state.provider === "youtube" || externalCtrl !== undefined);

  const persistNow = (force = false) => {
    const id = state.materialId;
    if (!id) return;
    const now = Date.now();
    if (!force && now - lastSavedAt < SAVE_THROTTLE_MS) return;
    lastSavedAt = now;
    void read
      .saveMediaState({
        materialId: id,
        positionSec: state.positionSec,
        ...(state.durationSec > 0 ? { durationSec: state.durationSec } : {}),
        playbackSpeed: state.playbackSpeed,
      })
      .catch(() => undefined);
  };

  // Loading a saved time and seeking both emit time updates, even when paused. Neither is playback.
  const recordPlayback = (pos: number, dur: number, ended = false) => {
    const id = state.materialId;
    if (!id || !state.playing || state.snippetEndSec !== undefined || !(dur > 0)) return;
    if (!ended && pos <= state.positionSec) return;
    const fraction = pos / dur;
    const entry = rememberReadingProgress(id, "media", fraction, fraction >= FINISHED_MEDIA_THRESHOLD);
    if (!entry?.finished) return;
    void read.recordReadingEvent("finished", id).catch(() => undoReadingFinish(id, entry));
  };

  const stopPreviewTicker = () => {
    if (previewTimer !== undefined) {
      clearInterval(previewTimer);
      previewTimer = undefined;
    }
  };

  const startPreviewTicker = () => {
    stopPreviewTicker();
    previewTimer = setInterval(() => {
      if (!state.playing || !state.materialId) {
        stopPreviewTicker();
        return;
      }
      const nextPos = state.positionSec + 0.25 * state.playbackSpeed;
      if (state.snippetEndSec !== undefined && nextPos >= state.snippetEndSec) {
        setState({ positionSec: state.snippetEndSec, playing: false, snippetEndSec: undefined });
        stopPreviewTicker();
        persistNow(true);
        return;
      }
      if (state.durationSec > 0 && nextPos >= state.durationSec) {
        recordPlayback(state.durationSec, state.durationSec, true);
        setState({ positionSec: state.durationSec, playing: false });
        stopPreviewTicker();
        persistNow(true);
        return;
      }
      recordPlayback(nextPos, state.durationSec);
      setState({ positionSec: nextPos });
      persistNow(false);
    }, 250);
  };

  const ensureSubscriptions = () => {
    if (unsubscribeCache) return;
    unsubscribeCache = read.onMediaCacheProgress((progress) => {
      if (progress.materialId === state.materialId) {
        setState({
          cacheProgress: progress,
          ...(progress.phase === "done" && state.mediaKind === "video" ? { cachedVideo: true } : {}),
        });
      }
    });
  };

  const ensureAudio = (): HTMLAudioElement | undefined => {
    if (typeof document === "undefined") return undefined;
    if (audio) return audio;
    const el = document.createElement("audio");
    el.preload = "metadata";
    el.addEventListener("loadedmetadata", () => {
      if (usesExternalBridge()) return;
      if (Number.isFinite(el.duration) && el.duration > 0) {
        setState({ durationSec: el.duration });
      }
    });
    el.addEventListener("timeupdate", () => {
      if (!state.materialId || usesExternalBridge()) return;
      const pos = el.currentTime;
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : state.durationSec;
      if (state.snippetEndSec !== undefined && pos >= state.snippetEndSec) {
        el.pause();
        setState({ positionSec: state.snippetEndSec, playing: false, snippetEndSec: undefined });
        persistNow(true);
        return;
      }
      if (!el.seeking) recordPlayback(pos, dur);
      setState({ positionSec: pos, ...(dur > 0 ? { durationSec: dur } : {}) });
      persistNow(false);
    });
    el.addEventListener("play", () => {
      if (!usesExternalBridge()) setState({ playing: true, backgroundSession: true, error: undefined });
    });
    el.addEventListener("pause", () => {
      if (!usesExternalBridge()) {
        const keepBg = Boolean(state.materialId && state.mountedReaderId !== state.materialId && state.backgroundSession);
        setState({ playing: false, backgroundSession: keepBg });
        persistNow(true);
      }
    });
    el.addEventListener("ended", () => {
      if (usesExternalBridge()) return;
      recordPlayback(state.durationSec, state.durationSec, true);
      setState({ playing: false, backgroundSession: false, snippetEndSec: undefined });
      persistNow(true);
    });
    el.addEventListener("error", () => {
      if (!isPreview && !usesExternalBridge()) {
        setState({ playing: false, error: "Could not play this media stream." });
      }
    });
    audio = el;
    return el;
  };

  const streamSrcFor = (material: MaterialRecord): string => {
    const raw = material.media?.streamUrl ?? "";
    if (raw.startsWith("blob:") || raw.startsWith("data:")) return raw;
    return `${MEDIA_SCHEME}://stream/${material.id}`;
  };

  const hydrateMaterial = async (material: MaterialRecord): Promise<void> => {
    if (!material.media) return;
    ensureSubscriptions();
    const isCachedVideo = material.media.kind === "video" && (material.media.cachedBytes ?? 0) > 0;
    if (state.materialId === material.id) {
      setState({
        title: material.title,
        subtitle: material.publication ?? hostLabel(material),
        videoId: material.media.videoId,
        cachedVideo: isCachedVideo,
        chapters: material.media.chapters ?? [],
        ...(material.media.durationSec && state.durationSec === 0 ? { durationSec: material.media.durationSec } : {}),
      });
      return;
    }

    if (state.materialId) {
      persistNow(true);
      audio?.pause();
      externalCtrl?.pause();
      stopPreviewTicker();
    }

    const saved = await read.getMediaState(material.id).catch(() => undefined);
    const pubKey = material.publication ?? hostLabel(material);
    const speed = saved?.playbackSpeed ?? hydratedSpeeds.get(pubKey) ?? 1;
    const positionSec = saved?.positionSec ?? 0;
    const durationSec = saved?.durationSec ?? material.media.durationSec ?? 0;

    const pipGeometry = loadPipGeometry();
    log.info("hydrateMaterial", {
      materialId: material.id,
      kind: material.media.kind,
      provider: material.media.provider,
      videoId: material.media.videoId,
      cachedVideo: isCachedVideo,
      positionSec,
      durationSec,
      speed,
    });
    setState({
      materialId: material.id,
      title: material.title,
      subtitle: pubKey,
      mediaKind: material.media.kind,
      provider: material.media.provider,
      videoId: material.media.videoId,
      cachedVideo: isCachedVideo,
      videoOpen: false,
      videoDismissed: false,
      videoLayout: "inline-pip",
      pipGeometry,
      playing: false,
      backgroundSession: false,
      positionSec,
      durationSec,
      playbackSpeed: speed,
      following: true,
      chapters: material.media.chapters ?? [],
      snippetEndSec: undefined,
      cacheProgress: undefined,
      error: undefined,
    });

    if (
      material.media.provider !== "youtube" &&
      (!isPreview || material.media.streamUrl.startsWith("data:") || material.media.streamUrl.startsWith("blob:"))
    ) {
      const el = ensureAudio();
      if (el) {
        el.src = streamSrcFor(material);
        el.playbackRate = speed;
        try {
          el.currentTime = positionSec;
        } catch {
          // Metadata not loaded yet; applied on play/seek.
        }
      }
    }
  };

  const unlockMediaGesture = (): void => {
    externalCtrl?.unlockGesture?.();
  };

  const play = async (material?: MaterialRecord): Promise<void> => {
    externalCtrl?.unlockGesture?.();
    if (material && material.id !== state.materialId) {
      await hydrateMaterial(material);
    }
    if (!state.materialId) return;
    const autoOpenVideo = state.mediaKind === "video" && !state.videoDismissed ? { videoOpen: true } : {};
    setState({ error: undefined, ...autoOpenVideo });
    log.info("play requested", {
      materialId: state.materialId,
      mediaKind: state.mediaKind,
      provider: state.provider,
      videoOpen: state.videoOpen,
      positionSec: state.positionSec,
      usesExternalBridge: usesExternalBridge(),
      hasExternalCtrl: Boolean(externalCtrl),
    });

    if (isPreview) {
      setState({ playing: true, backgroundSession: true });
      startPreviewTicker();
      return;
    }

    if (usesExternalBridge()) {
      setState({ playing: true, backgroundSession: true });
      if (externalCtrl) {
        externalCtrl.setPlaybackRate(state.playbackSpeed);
        externalCtrl.seekTo(state.positionSec);
        externalCtrl.play();
      }
      return;
    }

    const el = ensureAudio();
    if (!el) return;
    if (material && !el.src) {
      el.src = streamSrcFor(material);
    }
    el.playbackRate = state.playbackSpeed;
    if (Math.abs(el.currentTime - state.positionSec) > 0.5) {
      try {
        el.currentTime = state.positionSec;
      } catch {
        // Ignore before metadata loads
      }
    }
    try {
      await el.play();
      setState({ playing: true, backgroundSession: true });
    } catch (cause: unknown) {
      setState({
        playing: false,
        error: cause instanceof Error ? cause.message : "Playback failed.",
      });
    }
  };

  const pause = (): void => {
    log.info("pause requested", {
      materialId: state.materialId,
      mountedReaderId: state.mountedReaderId,
      positionSec: state.positionSec,
    });
    stopPreviewTicker();
    audio?.pause();
    externalCtrl?.pause();
    const keepBg = Boolean(state.materialId && state.mountedReaderId !== state.materialId && state.backgroundSession);
    setState({ playing: false, backgroundSession: keepBg, snippetEndSec: undefined });
    persistNow(true);
  };

  const togglePlay = async (material?: MaterialRecord): Promise<void> => {
    if (material && material.id !== state.materialId) {
      await play(material);
      return;
    }
    if (state.playing) pause();
    else await play(material);
  };

  const seekTo = async (seconds: number, material?: MaterialRecord, autoPlay = false): Promise<void> => {
    if (material && material.id !== state.materialId) {
      await hydrateMaterial(material);
    }
    if (!state.materialId) return;
    const max = state.durationSec > 0 ? state.durationSec : Number.POSITIVE_INFINITY;
    const clamped = Math.min(max, Math.max(0, seconds));
    setState({ positionSec: clamped, snippetEndSec: undefined });
    if (!isPreview) {
      if (usesExternalBridge()) {
        externalCtrl?.seekTo(clamped);
      } else if (audio) {
        try {
          audio.currentTime = clamped;
        } catch {
          // Ignore if not seekable yet
        }
      }
    }
    persistNow(true);
    if (autoPlay && !state.playing) {
      await play(material);
    }
  };

  const skip = (deltaSeconds: number, material?: MaterialRecord): void => {
    void seekTo(state.positionSec + deltaSeconds, material, false);
  };

  const setPlaybackSpeed = (speed: number): void => {
    const clamped = Math.min(3, Math.max(0.5, Math.round(speed * 100) / 100));
    if (state.subtitle) hydratedSpeeds.set(state.subtitle, clamped);
    if (audio) audio.playbackRate = clamped;
    externalCtrl?.setPlaybackRate(clamped);
    setState({ playbackSpeed: clamped });
    persistNow(true);
  };

  const stepPlaybackSpeed = (delta: number): void => {
    setPlaybackSpeed(state.playbackSpeed + delta);
  };

  const setFollowing = (following: boolean): void => {
    setState({ following });
  };

  const setVideoOpen = (videoOpen: boolean): void => {
    const videoDismissed = !videoOpen;
    if (state.videoOpen === videoOpen && state.videoDismissed === videoDismissed) return;
    setState({ videoOpen, videoDismissed });
  };

  const toggleVideoOpen = (): void => {
    setVideoOpen(!state.videoOpen);
  };

  const setVideoLayout = (videoLayout: VideoStageLayout): void => {
    if (videoLayout === "split") {
      setState({ videoLayout, videoOpen: true, videoDismissed: false });
      return;
    }
    if (state.videoLayout === videoLayout) return;
    setState({ videoLayout });
  };

  const setPipGeometry = (patch: Partial<VideoPipGeometry>): void => {
    const next: VideoPipGeometry = {
      xRatio: "xRatio" in patch ? clampRatio(patch.xRatio) : state.pipGeometry.xRatio,
      yRatio: "yRatio" in patch ? clampRatio(patch.yRatio) : state.pipGeometry.yRatio,
      width: patch.width !== undefined ? clampPipWidth(patch.width) : state.pipGeometry.width,
    };
    savePipGeometry(next);
    if (
      next.xRatio === state.pipGeometry.xRatio &&
      next.yRatio === state.pipGeometry.yRatio &&
      next.width === state.pipGeometry.width
    ) {
      return;
    }
    setState({ pipGeometry: next });
  };

  const togglePipZoom = (): void => {
    const nextWidth = state.pipGeometry.width >= 420 ? PIP_DEFAULT_WIDTH : PIP_ZOOMED_WIDTH;
    setPipGeometry({ width: nextWidth });
  };

  const bindExternalController = (ctrl: ExternalMediaController | undefined): void => {
    const changed = Boolean(externalCtrl) !== Boolean(ctrl);
    externalCtrl = ctrl;
    if (changed) {
      log.debug("bindExternalController", {
        bound: Boolean(ctrl),
        materialId: state.materialId,
        playing: state.playing,
      });
    }
    if (ctrl && usesExternalBridge()) {
      ctrl.setPlaybackRate(state.playbackSpeed);
      if (state.positionSec > 0) ctrl.seekTo(state.positionSec);
      if (state.playing) ctrl.play();
    }
  };

  const reportExternalProgress = (pos: number, dur?: number): void => {
    if (!state.materialId) return;
    const effDur = dur && dur > 0 ? dur : state.durationSec;
    if (state.snippetEndSec !== undefined && pos >= state.snippetEndSec) {
      externalCtrl?.pause();
      setState({ positionSec: state.snippetEndSec, playing: false, snippetEndSec: undefined });
      persistNow(true);
      return;
    }
    recordPlayback(pos, effDur);
    setState({ positionSec: pos, ...(effDur > 0 ? { durationSec: effDur } : {}) });
    persistNow(false);
  };

  const reportExternalState = (playing: boolean, ended = false): void => {
    if (ended) recordPlayback(state.durationSec, state.durationSec, true);
    const nextBg = ended
      ? false
      : playing
        ? true
        : Boolean(state.materialId && state.mountedReaderId !== state.materialId && state.backgroundSession);
    if (state.playing !== playing || ended) {
      log.info("reportExternalState", {
        materialId: state.materialId,
        playing,
        ended,
        backgroundSession: nextBg,
      });
    }
    setState({ playing, backgroundSession: nextBg, ...(ended ? { snippetEndSec: undefined } : {}) });
    if (!playing) persistNow(true);
  };

  const playSnippet = async (material: MaterialRecord, startSec: number, endSec: number): Promise<void> => {
    await seekTo(startSec, material, false);
    setState({ snippetEndSec: Math.max(startSec + 0.5, endSec) });
    await play(material);
  };

  const stop = (): void => {
    persistNow(true);
    stopPreviewTicker();
    externalCtrl?.pause();
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
    }
    state = {
      ...INITIAL_STATE,
      mountedReaderId: state.mountedReaderId,
      videoSlotElement: state.videoSlotElement,
      videoSlotMaterialId: state.videoSlotMaterialId,
      videoNativeControls: state.videoNativeControls,
      pipGeometry: loadPipGeometry(),
    };
    emit();
  };

  // The engine has rewound the saved position. Don't let a still-mounted player
  // restore its old playhead or write it back on stop. Leave other sessions alone.
  const resetForReread = (materialId: string): void => {
    if (state.materialId !== materialId) return;
    setState({ positionSec: 0, playing: false });
    stop();
  };

  const setMountedReader = (materialId: string | undefined): void => {
    if (state.mountedReaderId === materialId) return;
    log.info("setMountedReader", {
      prevMountedId: state.mountedReaderId,
      nextMountedId: materialId,
      activeMaterialId: state.materialId,
      playing: state.playing,
      backgroundSession: state.backgroundSession,
    });
    setState({ mountedReaderId: materialId });
  };

  const setVideoSlotElement = (el: HTMLElement | null, ownerMaterialId: string): void => {
    if (el === null) {
      if (state.videoSlotMaterialId !== ownerMaterialId || state.videoSlotElement === null) return;
      log.debug("setVideoSlotElement detached", { ownerMaterialId });
      externalCtrl?.onSlotDetaching?.(ownerMaterialId);
      setState({ videoSlotElement: null, videoSlotMaterialId: undefined });
      return;
    }
    if (state.videoSlotElement === el && state.videoSlotMaterialId === ownerMaterialId) return;
    log.debug("setVideoSlotElement attached", { ownerMaterialId });
    setState({ videoSlotElement: el, videoSlotMaterialId: ownerMaterialId });
  };

  const setVideoNativeControls = (enabled: boolean): void => {
    if (state.videoNativeControls === enabled) return;
    setState({ videoNativeControls: enabled });
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getState: () => state,
    setMountedReader,
    setVideoSlotElement,
    setVideoNativeControls,
    hydrateMaterial,
    unlockMediaGesture,
    play,
    pause,
    togglePlay,
    seekTo,
    skip,
    setPlaybackSpeed,
    stepPlaybackSpeed,
    setFollowing,
    setVideoOpen,
    toggleVideoOpen,
    setVideoLayout,
    setPipGeometry,
    togglePipZoom,
    bindExternalController,
    reportExternalProgress,
    reportExternalState,
    playSnippet,
    resetForReread,
    stop,
  };
}

export const mediaStore = createMediaStore();

export function useMediaPlayback(): MediaPlaybackSnapshot {
  return useSyncExternalStore(mediaStore.subscribe, mediaStore.getState, mediaStore.getState);
}
