// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeTranscript } from "@read/normalize";
import { readerText } from "./testContent";
import indexHtml from "../index.html?raw";
import type { MaterialRecord } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { AppSidebar } from "./AppSidebar";
import { MaterialReader } from "./MaterialReader";
import { VIDEO_DOCK_SLOT_ID, YoutubeBridgeHost } from "./YoutubeBridgeHost";
import { mediaStore } from "./mediaStore";
import { DEFAULT_PREFS, setReadingPrefs } from "./readingPrefs";

const VID_MAT_ID = "0123456789abcdef";
const p0 = "Welcome to this deep dive into large language models and pretraining.";
const p1 = "Here on the whiteboard is how tokenization converts UTF-8 bytes into integer ids.";
const cap1 = "00:03 · Tokenization & BPE";
const plain = `Intro\n\n${p0}\n\nTokenization & BPE\n\n${cap1}\n\n${p1}`;

const videoDoc = normalizeTranscript([
  { startSec: 0, endSec: 299, text: p0 },
  { startSec: 300, endSec: 600, text: p1 },
], {
  mediaKind: "video", sourceId: VID_MAT_ID, preserveParagraphs: true,
  chapters: [{ startSec: 0, title: "Intro" }, { startSec: 300, title: "Tokenization & BPE" }],
  keyframes: [{ caption: cap1, timeSec: 300, url: "quire-figure://" + VID_MAT_ID + "/1.png", width: 320, height: 180 }],
});

const videoMaterial: MaterialRecord = {
  id: VID_MAT_ID,
  url: "https://www.youtube.com/watch?v=zjkBMFhNj_g",
  finalUrl: "https://www.youtube.com/watch?v=zjkBMFhNj_g",
  title: "Deep Dive into LLMs",
  byline: "Andrej Karpathy",
  publication: "Andrej Karpathy",
  fetchedAt: "2026-11-25T12:00:00.000Z",
  readingMinutes: 60,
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
  readyViews: ["transcript", "shownotes"],
  extracted: {
    kind: "videoRecording",
    title: "Deep Dive into LLMs",
    publication: "Andrej Karpathy",
    creators: [{ role: "author", name: "Andrej Karpathy" }],
  },
  meta: {
    kind: "videoRecording",
    title: "Deep Dive into LLMs",
    publication: "Andrej Karpathy",
    creators: [{ role: "author", name: "Andrej Karpathy" }],
  },
  views: [
    {
      id: "transcript",
      label: "Transcript",
      url: "https://www.youtube.com/api/timedtext?v=zjkBMFhNj_g",
      mediaType: "text/x-quire-transcript",
      status: "ready",
    },
    {
      id: "shownotes",
      label: "Show notes",
      url: "https://www.youtube.com/watch?v=zjkBMFhNj_g",
      mediaType: "text/x-quire-shownotes",
      status: "ready",
    },
  ],
  primaryView: "transcript",
  reader: videoDoc.reader,
  markdown: `## Intro\n\n[00:00] ${p0}\n\n## Tokenization & BPE\n\n![${cap1}](quire-figure://${VID_MAT_ID}/1.png)\n\n[05:00] ${p1}`,
  plain,
  problems: [],
  media: {
    kind: "video",
    provider: "youtube",
    streamUrl: "https://www.youtube.com/watch?v=zjkBMFhNj_g",
    videoId: "zjkBMFhNj_g",
    durationSec: 3600,
    transcriptOrigin: "captions",
    chapters: [
      { startSec: 0, title: "Intro" },
      { startSec: 300, title: "Tokenization & BPE" },
    ],
  },
};

// These two scenarios mount the full reader and repeatedly move the live video
// between layouts. Give slow CI runners time to render each transition.
const playbackScenario = { timeout: 60_000 };

function holdPlaybackClock() {
  // Hold the preview player's ticker still between actions. Keep setTimeout
  // real for the asynchronous renderer flushes.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
}

beforeEach(() => {
  localStorage.clear();
  mediaStore.stop();
  setReadingPrefs(DEFAULT_PREFS);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    cb(0);
    return 1;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
});

afterEach(() => {
  mediaStore.stop();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("YouTube video article-first reading and collapsible VideoDock", () => {
  it("opens with video collapsed showing inline keyframe figures, expands VideoDock when activating a keyframe command or pressing m, and skips ±10s with j/l", playbackScenario, async () => {
    api.read = mockRead({
      getMaterial: vi.fn(async () => videoMaterial),
      listAnnotations: vi.fn(async () => []),
      resolveImage: vi.fn(async () => "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
      getMediaState: vi.fn(async () => undefined),
      saveMediaState: vi.fn(async () => undefined),
    });

    render(
      <>
        <MaterialReader id={VID_MAT_ID} onOpenLink={() => undefined} onOpenMaterial={() => undefined} />
        <YoutubeBridgeHost />
      </>,
    );
    await act(async () => {
      await flush();
      await flush();
    });

    // Default state: 680px inline hero cover in article flow, captions badge, inline keyframe figure, and NO active live stage yet
    expect(screen.getByRole("button", { name: "Quality: captions" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Play video" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Companion video" })).toBeNull();
    const initialSlot = document.getElementById(VIDEO_DOCK_SLOT_ID);
    expect(initialSlot).toBeTruthy();
    const captionNode = screen.getByText(cap1);
    const figure = captionNode.closest("figure")!;
    const playFrame = within(figure).getByRole("button", { name: "Play from here" });
    expect(figure.querySelector("img")?.src).toContain("data:image/png");
    fireEvent.click(captionNode);
    expect(mediaStore.getState().playing).toBe(false);

    holdPlaybackClock();
    // The explicit frame command seeks to 05:00, independent of the caption text (00:03).
    await act(async () => {
      fireEvent.click(playFrame);
      await flush();
      await flush();
    });
    expect(mediaStore.getState().positionSec).toBe(300);
    expect(mediaStore.getState().playing).toBe(true);
    expect(mediaStore.getState().videoOpen).toBe(true);
    const liveStage = screen.getByRole("region", { name: "Companion video" });
    expect(liveStage.getAttribute("data-stage-mode")).toBe("inline");
    expect(document.getElementById(VIDEO_DOCK_SLOT_ID)).toBe(initialSlot);
    expect(initialSlot?.className).toContain("relative");
    expect(initialSlot?.className).toContain("flex-1");

    // Scrolling past the inline hero automatically shrinks into the floating PiP without detaching the slot DOM node
    const viewport = document.querySelector<HTMLElement>(".reader-viewport")!;
    expect(viewport).toBeTruthy();
    await act(async () => {
      viewport.scrollTop = 320;
      fireEvent.scroll(viewport);
      await flush();
    });
    expect(liveStage.getAttribute("data-stage-mode")).toBe("pip");
    expect(screen.getByText("Playing in floating window")).toBeTruthy();
    expect(document.getElementById(VIDEO_DOCK_SLOT_ID)).toBe(initialSlot);

    // Dragging anywhere on the floating PiP surface parks it at the exact free coordinate (no forced corner snap)
    const dragSurface = liveStage.querySelector<HTMLElement>("[data-pip-drag-surface]")!;
    expect(dragSurface).toBeTruthy();
    await act(async () => {
      dragSurface.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 800, clientY: 500, bubbles: true }));
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 460, clientY: 220, bubbles: true }));
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 460, clientY: 220, bubbles: true }));
      await flush();
    });
    const parkedGeo = mediaStore.getState().pipGeometry;
    expect(parkedGeo.xRatio).toBeGreaterThan(0.1);
    expect(parkedGeo.xRatio).toBeLessThan(0.9);
    expect(parkedGeo.yRatio).toBeGreaterThan(0.1);
    expect(parkedGeo.yRatio).toBeLessThan(0.9);

    // Dragging a corner handle (`nw`) continuously scales the 16:9 floating window width
    const nwHandle = liveStage.querySelector<HTMLElement>('[data-pip-resize="nw"]')!;
    expect(nwHandle).toBeTruthy();
    await act(async () => {
      nwHandle.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 400, clientY: 200, bubbles: true }));
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 280, clientY: 130, bubbles: true }));
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 280, clientY: 130, bubbles: true }));
      await flush();
    });
    expect(mediaStore.getState().pipGeometry.width).toBeGreaterThan(420);
    expect(document.getElementById(VIDEO_DOCK_SLOT_ID)).toBe(initialSlot);

    // Closing the floating PiP (`×`) while scrolled down hides ONLY the floating window — keeping audio playing,
    // exposing a clear `Video` ("Show video (m)") button in CompanionPlayer, AND keeping the 680px Inline Hero intact at the top!
    const playerRegion = screen.getByRole("region", { name: "Media player" });
    await act(async () => {
      fireEvent.click(within(liveStage).getByRole("button", { name: "Hide video (m)" }));
      await flush();
    });
    expect(screen.queryByRole("region", { name: "Companion video" })).toBeNull();
    expect(mediaStore.getState().playing).toBe(true);
    const reopenVideoBtn = within(playerRegion).getByRole("button", { name: "Show video (m)" });
    expect(reopenVideoBtn.textContent).toContain("Video");
    expect(screen.getByRole("button", { name: "Reopen floating window" })).toBeTruthy();

    // Clicking `Video` in CompanionPlayer immediately re-opens the floating PiP right where it was parked
    await act(async () => {
      fireEvent.click(reopenVideoBtn);
      await flush();
    });
    expect(liveStage.getAttribute("data-stage-mode")).toBe("pip");

    // Closing the floating PiP again and scrolling back up to the top shows the 680px Inline Hero is NEVER lost
    await act(async () => {
      fireEvent.click(within(liveStage).getByRole("button", { name: "Hide video (m)" }));
      await flush();
      viewport.scrollTop = 0;
      fireEvent.scroll(viewport);
      await flush();
    });
    expect(liveStage.getAttribute("data-stage-mode")).toBe("inline");

    // Switching to side-by-side split view opens the resizable Split video stage with chapters while keeping the exact same slot node
    await act(async () => {
      fireEvent.click(within(playerRegion).getByRole("button", { name: "Split video beside transcript" }));
      await flush();
    });
    expect(liveStage.getAttribute("data-stage-mode")).toBe("split");
    const splitPane = screen.getByLabelText("Split video stage");
    expect(splitPane.textContent).toContain("Chapters");
    expect(splitPane.textContent).toContain("Tokenization & BPE");
    expect(document.getElementById(VIDEO_DOCK_SLOT_ID)).toBe(initialSlot);

    // Video skip keys use ±10s (`l` -> +10s, `j` -> -10s)
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "l" });
      await flush();
    });
    expect(mediaStore.getState().positionSec).toBe(310);
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "j" });
      await flush();
    });
    expect(mediaStore.getState().positionSec).toBe(300);

    // Pressing `m` in split view exits split back to inline hero, and pressing `m` again collapses live video back to the inline `Show video` cover (never losing the entry point)
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "m" });
      await flush();
    });
    expect(liveStage.getAttribute("data-stage-mode")).toBe("inline");
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "m" });
      await flush();
    });
    expect(mediaStore.getState().playing).toBe(true);
    expect(screen.queryByRole("region", { name: "Companion video" })).toBeNull();
    expect(screen.getByRole("button", { name: "Show video" })).toBeTruthy();
    expect(document.getElementById(VIDEO_DOCK_SLOT_ID)).toBe(initialSlot);
  });

  it("offers Sign in to YouTube on bot-gated YouTube videos and upgrades straight into captions after signing in", async () => {
    const gatedMaterial: MaterialRecord = {
      ...videoMaterial,
      mediaType: "text/x-quire-shownotes",
      readyViews: ["shownotes"],
      primaryView: "shownotes",
      views: [
        {
          id: "shownotes",
          label: "Show notes",
          url: "https://www.youtube.com/watch?v=zjkBMFhNj_g",
          mediaType: "text/x-quire-shownotes",
          status: "ready",
        },
      ],
      reader: readerText("No video description was provided."),
      markdown: "No video description was provided.",
      plain: "No video description was provided.",
      media: {
        kind: "video",
        provider: "youtube",
        streamUrl: "https://www.youtube.com/watch?v=zjkBMFhNj_g",
        videoId: "zjkBMFhNj_g",
        transcriptOrigin: "absent",
      },
    };

    let current = gatedMaterial;
    const signInYoutube = vi.fn(async () => {
      current = videoMaterial;
      return {
        syncIntervalMinutes: 30,
        keepCapture: true,
        codexPath: "",
        agentModel: "",
        agentReasoningEffort: "" as const,
        dataDirectory: "/data",
        checkUpdatesAutomatically: false,
        youtubeConnected: true,
      };
    });

    api.read = mockRead({
      getMaterial: vi.fn(async () => current),
      listAnnotations: vi.fn(async () => []),
      resolveImage: vi.fn(async () => undefined),
      getMediaState: vi.fn(async () => undefined),
      saveMediaState: vi.fn(async () => undefined),
      signInYoutube,
      listTranscriptionJobs: vi.fn(async () => []),
    });

    render(
      <MaterialReader id={VID_MAT_ID} onOpenLink={() => undefined} onOpenMaterial={() => undefined} />,
    );
    await act(async () => {
      await flush();
      await flush();
    });

    expect(
      screen.getByText(/YouTube hid captions and player details on this network/i),
    ).toBeTruthy();
    const signInBtn = screen.getByRole("button", { name: "Sign in to YouTube…" });

    await act(async () => {
      fireEvent.click(signInBtn);
      await flush();
      await flush();
    });

    expect(signInYoutube).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Quality: captions" })).toBeTruthy();
    expect(screen.getByText(p0)).toBeTruthy();
  });

  it("enforces strict least-privilege renderer CSP without loopback proxy or custom player iframe wildcards", () => {
    const frameSrc = indexHtml.match(/frame-src\s+([^;"]+)/)?.[1] ?? "";
    const mediaSrc = indexHtml.match(/media-src\s+([^;"]+)/)?.[1] ?? "";
    const connectSrc = indexHtml.match(/connect-src\s+([^;"]+)/)?.[1] ?? "";
    expect(frameSrc).toContain("quire-artifact:");
    expect(frameSrc).not.toContain("quire-player:");
    expect(frameSrc).not.toContain("http://127.0.0.1:*");
    expect(mediaSrc).toContain("quire-media:");
    expect(mediaSrc).not.toContain("http://127.0.0.1:*");
    expect(connectSrc).not.toContain("http://127.0.0.1:*");
  });

  it("preserves the single live video player across article switches without flashing NowPlayingBar when paused or overlapping native controls", playbackScenario, async () => {
    holdPlaybackClock();
    const OTHER_MAT_ID = "fedcba9876543210";
    const otherVideoMaterial: MaterialRecord = {
      ...videoMaterial,
      id: OTHER_MAT_ID,
      title: "Second CppCon Talk",
    };

    api.read = mockRead({
      getMaterial: vi.fn(async (id: string) => (id === OTHER_MAT_ID ? otherVideoMaterial : videoMaterial)),
      listAnnotations: vi.fn(async () => []),
      resolveImage: vi.fn(async () => undefined),
      getMediaState: vi.fn(async (id: string) =>
        id === VID_MAT_ID
          ? { materialId: VID_MAT_ID, positionSec: 164, playbackSpeed: 1, updatedAt: "2026-12-03T00:00:00.000Z" }
          : undefined,
      ),
      saveMediaState: vi.fn(async () => undefined),
      getUpdateState: vi.fn(async () => ({ phase: "idle" as const, current: "0.2.0" })),
    });

    const renderShell = (activeId: string) => (
      <>
        <AppSidebar
          scope={{ kind: "inbox" }}
          onScope={() => undefined}
          inbox={[]}
          queueCount={0}
          conversationCount={0}
          runningCount={0}
          tags={[]}
          sources={[]}
          onHide={() => undefined}
          onOpenSettings={() => undefined}
          onOpenMaterial={() => undefined}
        />
        <MaterialReader id={activeId} onOpenLink={() => undefined} onOpenMaterial={() => undefined} />
        <YoutubeBridgeHost />
      </>
    );

    const { rerender } = render(renderShell(VID_MAT_ID));
    await act(async () => {
      await flush();
      await flush();
    });

    // Saved positionSec=164 is hydrated while paused — switching to another article MUST NOT flash NowPlayingBar
    expect(mediaStore.getState().positionSec).toBe(164);
    expect(mediaStore.getState().playing).toBe(false);
    rerender(renderShell(OTHER_MAT_ID));
    expect(screen.queryByRole("region", { name: "Now playing" })).toBeNull();
    await act(async () => {
      await flush();
      await flush();
    });
    expect(screen.queryByRole("region", { name: "Now playing" })).toBeNull();

    // Switch back to Video 1 and start playback
    rerender(renderShell(VID_MAT_ID));
    await act(async () => {
      await flush();
      await flush();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Play video" }));
      await flush();
      await flush();
    });

    const stage1 = screen.getByRole("region", { name: "Companion video" });
    expect(stage1.getAttribute("data-stage-mode")).toBe("inline");
    expect(mediaStore.getState().videoNativeControls).toBe(true);
    // Inline action bar sits in a dedicated header strip above the video slot so HTML buttons never overlap native player controls
    const floatBtn = within(stage1).getByRole("button", { name: "Float video in window" });
    const slotBeforeSwitch = document.getElementById(VIDEO_DOCK_SLOT_ID)!;
    expect(floatBtn.closest(`#${VIDEO_DOCK_SLOT_ID}`)).toBeNull();

    // Floating PiP mode places the drag header above the 16:9 slot without suppressing native YouTube controls
    await act(async () => {
      fireEvent.click(floatBtn);
      await flush();
    });
    expect(stage1.getAttribute("data-stage-mode")).toBe("pip");
    expect(mediaStore.getState().videoNativeControls).toBe(true);
    expect(stage1.querySelector("[data-pip-drag-surface]")?.contains(slotBeforeSwitch)).toBe(false);
    // Unpin back to inline before testing article switch
    await act(async () => {
      fireEvent.click(within(stage1).getByRole("button", { name: "Dock video in article" }));
      await flush();
    });

    // Switch to OTHER_MAT_ID while Video 1 is actively playing: Video 1 keeps playing in NowPlayingBar (not hijacked by Video 2)
    rerender(renderShell(OTHER_MAT_ID));
    await act(async () => {
      await flush();
      await flush();
    });
    expect(mediaStore.getState().materialId).toBe(VID_MAT_ID);
    expect(mediaStore.getState().playing).toBe(true);
    expect(mediaStore.getState().videoOpen).toBe(true);
    expect(screen.getByRole("region", { name: "Now playing" })).toBeTruthy();

    // Switch back to VID_MAT_ID: NowPlayingBar disappears without flicker and the stage re-docks live!
    rerender(renderShell(VID_MAT_ID));
    expect(screen.queryByRole("region", { name: "Now playing" })).toBeNull();
    await act(async () => {
      await flush();
      await flush();
    });
    const stageAfterReturn = screen.getByRole("region", { name: "Companion video" });
    expect(stageAfterReturn.getAttribute("data-stage-mode")).toBe("inline");
    expect(document.getElementById(VIDEO_DOCK_SLOT_ID)).toBeTruthy();
  });
});
