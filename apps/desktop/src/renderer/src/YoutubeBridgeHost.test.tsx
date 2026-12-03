// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { MaterialRecord } from "../../shared/contracts";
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
const LOOPBACK_BASE = "http://localhost:55018/0123456789abcdef0123456789abcdef";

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

describe("YoutubeBridgeHost native <video> gesture and persistence lifecycle", () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    mediaStore.stop();
    mediaStore.setMountedReader(undefined);
    cleanup();
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it("assigns HLS .m3u8 src and invokes video.play() synchronously inside the user click gesture, survives readyState=0 rejections, and keeps one <video> across article switches", async () => {
    api.read = mockRead({
      getSettings: vi.fn(async () => ({
        keepCapture: true,
        reflowJudge: "rules" as const,
        typesafeApiKeySet: false,
        codexPath: "codex",
        agentModel: "",
        agentReasoningEffort: "" as const,
        syncIntervalMinutes: 30,
        checkUpdatesAutomatically: false,
        asrProvider: "local" as const,
        asrBaseUrl: "",
        asrModel: "whisper-1",
        asrApiKeySet: false,
        localWhisperModel: "large-v3-turbo",
        youtubeConnected: true,
        youtubePlayerBaseUrl: LOOPBACK_BASE,
        dataDirectory: "/tmp/quire-test",
      })),
      getMediaState: vi.fn(async () => ({
        materialId: VID_MAT_ID,
        positionSec: 164,
        playbackSpeed: 1.25,
        updatedAt: "2026-12-03T00:00:00.000Z",
      })),
      saveMediaState: vi.fn(async () => undefined),
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`/prewarm/${VID_MAT_ID}`)) {
        return new Response(JSON.stringify({ ok: true, hls: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    let synchronousPlayCallsInClick = 0;
    let synchronousSrcAtPlay: string | null = null;
    let rejectFirstPlay = true;

    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      synchronousSrcAtPlay = this.getAttribute("src");
      if (rejectFirstPlay) {
        rejectFirstPlay = false;
        return Promise.reject(new DOMException("Early load race", "NotAllowedError"));
      }
      Object.defineProperty(this, "paused", { configurable: true, value: false });
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, "paused", { configurable: true, value: true });
    });
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);

    function Harness({ activeReaderId }: { activeReaderId: string }) {
      return (
        <div>
          {activeReaderId === VID_MAT_ID ? (
            <div
              data-testid="dock-slot"
              ref={(el) => mediaStore.setVideoSlotElement(el, VID_MAT_ID)}
            />
          ) : (
            <div data-testid="other-article">Other article</div>
          )}
          <button
            type="button"
            onClick={() => {
              mediaStore.unlockMediaGesture();
              mediaStore.setVideoOpen(true);
              void mediaStore.play(videoMaterial);
              synchronousPlayCallsInClick = playSpy.mock.calls.length;
            }}
          >
            Trigger Play
          </button>
          <YoutubeBridgeHost />
        </div>
      );
    }

    mediaStore.setMountedReader(VID_MAT_ID);
    await mediaStore.hydrateMaterial(videoMaterial);

    const { getByTestId, getByText, rerender } = render(<Harness activeReaderId={VID_MAT_ID} />);
    await act(async () => {
      await flush();
      await flush();
    });

    const dockSlot = getByTestId("dock-slot");
    const videoBeforePlay = dockSlot.querySelector("video") as HTMLVideoElement;
    expect(videoBeforePlay).toBeTruthy();
    expect(videoBeforePlay.getAttribute("src")).toBeNull();

    // User clicks Play: src + video.play() MUST execute synchronously inside the click handler!
    await act(async () => {
      fireEvent.click(getByText("Trigger Play"));
      await flush();
    });

    expect(synchronousPlayCallsInClick).toBe(1);
    expect(synchronousSrcAtPlay).toBe(
      `http://127.0.0.1:55018/0123456789abcdef0123456789abcdef/hls/${VID_MAT_ID}/index.m3u8?kind=video`,
    );
    // Even though the first readyState=0 play() rejected with NotAllowedError, mediaStore.playing stays true
    // so when the 1.3 MB .m3u8 finishes parsing and fires onCanPlay, playback resumes automatically!
    expect(mediaStore.getState().playing).toBe(true);

    await act(async () => {
      fireEvent.canPlay(videoBeforePlay);
      await flush();
    });
    expect(playSpy.mock.calls.length).toBe(2);
    expect(dockSlot.querySelector("video")).toBe(videoBeforePlay);

    // Switch to another article while playing: the exact same <video> element parks offscreen without unmounting
    mediaStore.setMountedReader("fedcba9876543210");
    rerender(<Harness activeReaderId="fedcba9876543210" />);
    await act(async () => {
      await flush();
    });
    expect(videoBeforePlay.isConnected).toBe(true);

    // Switch back to the video article: the exact same <video> element re-docks into the slot
    mediaStore.setMountedReader(VID_MAT_ID);
    rerender(<Harness activeReaderId={VID_MAT_ID} />);
    await act(async () => {
      await flush();
    });
    expect(getByTestId("dock-slot").querySelector("video")).toBe(videoBeforePlay);
  });
});
