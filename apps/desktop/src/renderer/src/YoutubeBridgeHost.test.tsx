// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type {
  MaterialRecord,
  YoutubeStageCommand,
  YoutubeStageSyncInput,
  YoutubeStageTelemetry,
} from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({
  get read() {
    return api.read;
  },
  isPreview: false,
}));

import { YoutubeBridgeHost } from "./YoutubeBridgeHost";
import { mediaStore } from "./mediaStore";

const VID_MAT_ID = "a071a78611f1ad41";
const VIDEO_ID = "nqEwi-DU2oo";

const videoMaterial: MaterialRecord = {
  id: VID_MAT_ID,
  url: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
  finalUrl: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
  title: "Contracts and Contract Assertions in C++26",
  byline: "Timur Doumler",
  publication: "CppCon",
  fetchedAt: "2026-12-03T00:00:00.000Z",
  readingMinutes: 64,
  origin: "web",
  mediaType: "text/x-quire-transcript",
  quality: {
    completeness: "declared_full",
    conformance: "conformant",
    identityConfidence: "strong",
    safety: "safe",
    warnings: [],
  },
  tags: [],
  kind: "videoRecording",
  readyViews: ["transcript"],
  extracted: {
    kind: "videoRecording",
    title: "Contracts and Contract Assertions in C++26",
    publication: "CppCon",
    creators: [{ role: "author", name: "Timur Doumler" }],
  },
  meta: {
    kind: "videoRecording",
    title: "Contracts and Contract Assertions in C++26",
    publication: "CppCon",
    creators: [{ role: "author", name: "Timur Doumler" }],
  },
  views: [
    {
      id: "transcript",
      label: "Transcript",
      url: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
      mediaType: "text/x-quire-transcript",
      status: "ready",
    },
  ],
  primaryView: "transcript",
  reader: { schema: "reader.document.v2", payload: JSON.stringify({ type: "root", losses: [], children: [] }) },
  markdown: "Transcript body.",
  plain: "Transcript body.",
  problems: [],
  media: {
    kind: "video",
    provider: "youtube",
    streamUrl: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
    videoId: VIDEO_ID,
    durationSec: 3823,
    transcriptOrigin: "agent_refined",
    chapters: [{ title: "Introduction", startSec: 0 }],
  },
};

function makeDomRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("YoutubeBridgeHost native child Webview lifecycle", () => {
  beforeEach(() => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
  });

  afterEach(() => {
    mediaStore.stop();
    mediaStore.setMountedReader(undefined);
    cleanup();
    vi.restoreAllMocks();
  });

  it("drives native youtube-stage sync, direct play/seek/rate commands, toolbar clipping, ad/seek guards, modal occlusion, and article switches", async () => {
    let stageListener: ((state: YoutubeStageTelemetry) => void) | undefined;
    const syncCalls: YoutubeStageSyncInput[] = [];
    const cmdCalls: Array<{ cmd: YoutubeStageCommand; value?: number | undefined }> = [];

    api.read = mockRead({
      getMediaState: vi.fn(async () => ({
        materialId: VID_MAT_ID,
        positionSec: 164,
        playbackSpeed: 1.25,
        updatedAt: "2026-12-03T00:00:00.000Z",
      })),
      saveMediaState: vi.fn(async () => undefined),
      youtubeStageSync: vi.fn(async (input: YoutubeStageSyncInput) => {
        syncCalls.push(input);
      }),
      youtubeStageCommand: vi.fn(async (cmd: YoutubeStageCommand, value?: number) => {
        cmdCalls.push({ cmd, value });
      }),
      onYoutubeStageState: (listener) => {
        stageListener = listener;
        return () => {
          stageListener = undefined;
        };
      },
    });

    // Slot starts at y=30 (partially scrolled under the 52px ReaderToolbar): bounds MUST clamp to y=52!
    let slotTop = 30;
    function Harness({
      activeReaderId,
      modalOpen = false,
      drawerKind,
    }: {
      activeReaderId: string;
      modalOpen?: boolean;
      drawerKind?: "" | "video-stage";
    }) {
      return (
        <div>
          <div
            data-testid="body-area"
            ref={(el) => {
              if (el) {
                el.getBoundingClientRect = () => makeDomRect(240, 52, 960, 748);
              }
            }}
          >
            {activeReaderId === VID_MAT_ID ? (
              <div data-stage-mode="inline">
                <div
                  data-testid="dock-slot"
                  ref={(el) => {
                    if (el) {
                      el.getBoundingClientRect = () => makeDomRect(320, slotTop, 680, 354);
                    }
                    mediaStore.setVideoSlotElement(el, VID_MAT_ID);
                  }}
                />
              </div>
            ) : (
              <div data-testid="other-article">Other article</div>
            )}
          </div>
          {modalOpen ? <div className="t-scrim" role="dialog" /> : null}
          {drawerKind !== undefined ? <div data-drawer={drawerKind} role="dialog" /> : null}
          <YoutubeBridgeHost />
        </div>
      );
    }

    mediaStore.setMountedReader(VID_MAT_ID);
    await mediaStore.hydrateMaterial(videoMaterial);

    const { rerender } = render(<Harness activeReaderId={VID_MAT_ID} />);
    await act(async () => {
      await flush();
    });

    // Before clicking Play or opening video, no active stage video is loaded
    expect(syncCalls.every((c) => c.visible === false && c.videoId === undefined)).toBe(true);

    // Clicking Play creates/syncs the native stage with clamped bounds (y clamped from 30 -> 52!)
    syncCalls.length = 0;
    await act(async () => {
      mediaStore.setVideoOpen(true);
      await mediaStore.play(videoMaterial);
      await flush();
    });

    const launchCall = syncCalls.find((c) => c.videoId === VIDEO_ID && c.visible);
    expect(launchCall).toBeTruthy();
    expect(launchCall?.startSec).toBe(164);
    expect(launchCall?.playbackRate).toBe(1.25);
    expect(launchCall?.autoplay).toBe(true);
    expect(launchCall?.bounds).toEqual({
      x: 320,
      y: 52,
      width: 680,
      height: 332,
    });

    // Direct seek, rate, and pause commands dispatch straight to youtubeStageCommand (zero yt-dlp / fetch)
    cmdCalls.length = 0;
    await act(async () => {
      await mediaStore.seekTo(600);
      mediaStore.setPlaybackSpeed(1.5);
      await flush();
    });
    expect(cmdCalls).toEqual([
      { cmd: "seek", value: 600 },
      { cmd: "rate", value: 1.5 },
    ]);

    // Stale pre-seek time tick (165s) arriving immediately after seek(600) is ignored by seek guard
    act(() => {
      stageListener?.({
        event: "time",
        videoId: VIDEO_ID,
        playing: true,
        currentTime: 165,
        duration: 3823,
      });
    });
    expect(mediaStore.getState().positionSec).toBe(600);

    // Post-seek tick (600.4s) clears guard and updates progress; adShowing ticks never overwrite position/duration
    act(() => {
      stageListener?.({
        event: "seeked",
        videoId: VIDEO_ID,
        playing: true,
        currentTime: 600.4,
        duration: 3823,
      });
      stageListener?.({
        event: "time",
        videoId: VIDEO_ID,
        playing: true,
        adShowing: true,
        currentTime: 2.0,
        duration: 15.0,
      });
    });
    expect(mediaStore.getState().positionSec).toBeCloseTo(600.4, 1);
    expect(mediaStore.getState().durationSec).toBe(3823);

    // Opening any `.t-scrim` modal immediately hides the native WKWebView while keeping audio playing
    syncCalls.length = 0;
    rerender(<Harness activeReaderId={VID_MAT_ID} modalOpen={true} />);
    await act(async () => {
      await flush();
    });
    expect(syncCalls.some((c) => c.videoId === VIDEO_ID && c.visible === false)).toBe(true);
    expect(mediaStore.getState().playing).toBe(true);

    // Closing the modal restores native stage visibility
    slotTop = 80;
    syncCalls.length = 0;
    rerender(<Harness activeReaderId={VID_MAT_ID} modalOpen={false} />);
    await act(async () => {
      await flush();
    });
    expect(syncCalls.some((c) => c.videoId === VIDEO_ID && c.visible === true && c.bounds?.y === 80)).toBe(true);

    // Responsive `[data-drawer]` overlays also hide the native WKWebView, except `data-drawer="video-stage"`
    syncCalls.length = 0;
    rerender(<Harness activeReaderId={VID_MAT_ID} drawerKind="" />);
    await act(async () => {
      await flush();
    });
    expect(syncCalls.some((c) => c.videoId === VIDEO_ID && c.visible === false)).toBe(true);

    syncCalls.length = 0;
    rerender(<Harness activeReaderId={VID_MAT_ID} drawerKind="video-stage" />);
    await act(async () => {
      await flush();
    });
    expect(syncCalls.some((c) => c.videoId === VIDEO_ID && c.visible === true)).toBe(true);

    // Switching to another article hides the visual stage while keeping background audio alive
    syncCalls.length = 0;
    mediaStore.setMountedReader("fedcba9876543210");
    rerender(<Harness activeReaderId="fedcba9876543210" />);
    await act(async () => {
      await flush();
    });
    expect(syncCalls.some((c) => c.videoId === VIDEO_ID && c.visible === false)).toBe(true);
    expect(mediaStore.getState().playing).toBe(true);

    // Stopping playback tears down stage visibility completely
    syncCalls.length = 0;
    act(() => {
      mediaStore.stop();
    });
    await act(async () => {
      await flush();
    });
    expect(syncCalls.some((c) => c.videoId === undefined && c.visible === false)).toBe(true);
  });

  it("does not observe document.body until a YouTube stage video is active", async () => {
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    api.read = mockRead({
      getMediaState: vi.fn(async () => undefined),
      saveMediaState: vi.fn(async () => undefined),
      youtubeStageSync: vi.fn(async () => undefined),
      youtubeStageCommand: vi.fn(async () => undefined),
      onYoutubeStageState: () => () => undefined,
    });

    render(<YoutubeBridgeHost />);
    await act(async () => {
      await flush();
    });
    expect(observeSpy).not.toHaveBeenCalled();

    mediaStore.setMountedReader(VID_MAT_ID);
    await mediaStore.hydrateMaterial(videoMaterial);
    await act(async () => {
      mediaStore.setVideoOpen(true);
      await mediaStore.play(videoMaterial);
      await flush();
    });
    expect(observeSpy).toHaveBeenCalledWith(document.body, expect.objectContaining({ subtree: true }));
  });
});
