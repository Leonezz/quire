// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMarkdownRepresentations, formatShowNotesMarkdown, normalizeTranscript } from "@read/normalize";
import { readerText } from "./testContent";
import { parseLocator } from "@read/content/locator";
import type { MaterialRecord } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { AppSidebar } from "./AppSidebar";
import { MaterialReader } from "./MaterialReader";
import { mediaStore } from "./mediaStore";
import { DEFAULT_PREFS, setReadingPrefs } from "./readingPrefs";

const ID = "a1b2c3d4e5f60718";
const p0 = "Welcome back to the podcast where we discuss scaling laws.";
const p1 = "Pretraining compute grew faster than tokens until the internet became finite.";
const plain = `${p0}\n\n${p1}`;

const transcript = normalizeTranscript([
  { startSec: 0, endSec: 278, text: p0, speaker: "Dwarkesh Patel" },
  { startSec: 278, endSec: 600, text: p1, speaker: "Ilya Sutskever" },
], { sourceId: ID, mediaKind: "audio", preserveParagraphs: true });

const podcastMaterial: MaterialRecord = {
  id: ID,
  url: "https://dwarkesh.example.test/p/scaling",
  finalUrl: "https://dwarkesh.example.test/p/scaling",
  title: "Ilya Sutskever — Scaling",
  byline: "Dwarkesh Patel",
  publication: "Dwarkesh Podcast",
  fetchedAt: "2026-11-25T10:00:00.000Z",
  readingMinutes: 62,
  origin: "feed",
  mediaType: "text/x-quire-transcript",
  quality: {
    completeness: "declared_full",
    conformance: "conformant",
    identityConfidence: "strong",
    safety: "safe",
    warnings: [],
  },
  tags: [],
  kind: "podcastEpisode",
  readyViews: ["transcript", "shownotes"],
  extracted: {
    kind: "podcastEpisode",
    title: "Ilya Sutskever — Scaling",
    publication: "Dwarkesh Podcast",
    creators: [{ role: "host", name: "Dwarkesh Patel" }],
  },
  meta: {
    kind: "podcastEpisode",
    title: "Ilya Sutskever — Scaling",
    publication: "Dwarkesh Podcast",
    creators: [{ role: "host", name: "Dwarkesh Patel" }],
  },
  views: [
    {
      id: "transcript",
      label: "Transcript",
      url: "https://dwarkesh.example.test/ep.vtt",
      mediaType: "text/x-quire-transcript",
      status: "ready",
    },
    {
      id: "shownotes",
      label: "Show notes",
      url: "https://dwarkesh.example.test/p/scaling",
      mediaType: "text/x-quire-shownotes",
      status: "ready",
    },
  ],
  primaryView: "transcript",
  reader: transcript.reader,
  markdown: `[00:00] **Dwarkesh**: ${p0}\n\n[04:38] **Ilya**: ${p1}`,
  plain,
  problems: [],
  media: {
    kind: "audio",
    provider: "podcast",
    streamUrl: "https://cdn.example.test/scaling.mp3",
    durationSec: 3720,
    transcriptOrigin: "official",
    chapters: [
      { startSec: 0, title: "Cold Open" },
      { startSec: 278, title: "Why Pre-training Changed" },
    ],
  },
};

beforeEach(() => {
  localStorage.clear();
  mediaStore.stop();
  // Keep exact seek destinations stable while React flushes the player UI.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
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

describe("Podcast reading and companion player", () => {
  it("saves the source locator and the declared time window on an opaque recording clock", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 50, 800, 840));
    api.read = mockRead({
      getMaterial: vi.fn(async () => podcastMaterial),
      listAnnotations: vi.fn(async () => []),
      saveAnnotation: vi.fn(async (note) => note),
      getMediaState: vi.fn(async () => undefined),
    });
    render(<MaterialReader id={ID} onOpenLink={vi.fn()} onOpenMaterial={vi.fn()} />);
    await act(flush);
    const range = document.createRange();
    range.getBoundingClientRect = () => new DOMRect(210, 300, 120, 18);
    range.selectNodeContents(screen.getByText(p1));
    act(() => {
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Highlight yellow" })); await flush(); });
    const note = vi.mocked(api.read.saveAnnotation).mock.calls[0]![0];
    expect(note).toMatchObject({ timeRange: [278, 600], mediaClock: expect.stringMatching(/^m\.[a-f0-9]{64}$/) });
    expect(parseLocator(note.locator)).toMatchObject({
      schema: "content.locator.v1", quote: { exact: p1 }, context: { owner: { kind: "material", materialId: ID, view: "transcript" } },
    });
    expect(JSON.stringify(note)).not.toContain(podcastMaterial.media!.streamUrl);
  });

  it("renders accessible playback controls, syncs speaker turns and active cues, binds k/j/l without touching Space, and keeps NowPlayingBar in sidebar when navigating away", async () => {
    api.read = mockRead({
      getMaterial: vi.fn(async () => podcastMaterial),
      listAnnotations: vi.fn(async () => []),
      resolveImage: vi.fn(async (u: string) => u),
      getMediaState: vi.fn(async () => undefined),
      saveMediaState: vi.fn(async () => undefined),
      getUpdateState: vi.fn(async () => ({ phase: "idle" as const, current: "0.2.0" })),
    });

    const { unmount } = render(
      <MaterialReader id={ID} onOpenLink={() => undefined} onOpenMaterial={() => undefined} />,
    );
    await act(async () => {
      await flush();
      await flush();
    });

    // Quality pill shows publisher transcript
    expect(screen.getByRole("button", { name: "Quality: publisher transcript" })).toBeTruthy();
    // Reading the transcript to the end must never evict the unplayed episode.
    const viewport = document.querySelector<HTMLElement>(".reader-viewport")!;
    Object.defineProperties(viewport, { clientHeight: { value: 500 }, scrollHeight: { value: 1500 } });
    fireEvent.wheel(viewport);
    viewport.scrollTop = 990;
    fireEvent.scroll(viewport);
    expect(api.read.recordReadingEvent).not.toHaveBeenCalled();

    const stampBtn = screen.getByRole("button", { name: "04:38" });
    const turn0 = screen.getByText(p0).closest("section")!;
    const turn1 = screen.getByText(p1).closest("section")!;
    expect(within(turn0).getByText("Dwarkesh Patel")).toBeTruthy();
    expect(within(turn1).getByText("Ilya Sutskever")).toBeTruthy();
    expect(within(turn1).getByRole("button", { name: "04:38" })).toBe(stampBtn);
    expect(turn1.querySelector("p")?.textContent).toBe(p1);

    // This utterance carries the same clock as the player's primary stream.
    await act(async () => {
      fireEvent.click(stampBtn);
      await flush();
    });
    expect(mediaStore.getState().playing).toBe(true);
    expect(mediaStore.getState().positionSec).toBe(278);
    expect(turn1.getAttribute("data-active-turn")).toBe("true");
    expect(turn0.hasAttribute("data-active-turn")).toBe(false);

    // Space does NOT pause playback (reserved for scrolling)
    const spaceEvent = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    document.dispatchEvent(spaceEvent);
    expect(spaceEvent.defaultPrevented).toBe(false);
    expect(mediaStore.getState().playing).toBe(true);

    // Pressing `k` toggles pause
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "k" });
      await flush();
    });
    expect(mediaStore.getState().playing).toBe(false);

    // Resume playback, then unmount reader (simulating switching back to Inbox): NowPlayingBar appears in AppSidebar
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "k" });
      await flush();
    });
    expect(mediaStore.getState().playing).toBe(true);
    unmount();

    const onOpenMaterial = vi.fn();
    render(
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
        onOpenMaterial={onOpenMaterial}
      />,
    );
    const nowPlaying = screen.getByRole("region", { name: "Now playing" });
    expect(within(nowPlaying).getByText("Ilya Sutskever — Scaling")).toBeTruthy();
    fireEvent.click(within(nowPlaying).getByText("Ilya Sutskever — Scaling"));
    expect(onOpenMaterial).toHaveBeenCalledWith(ID);
  });

  it("renders headings and seek links from the show-notes importer and leaves undeclared roles empty", async () => {
    const collapsedNotes =
      "本期嘉宾 Oliver Schusser 负责 Apple Music 副总裁 赛博对话官 电动Emma 节目介绍 从iPod到AI音乐创作。 核心议题01:14 AI生成音乐浪潮下如何应对挑战 04:08 音乐行业真正稀缺的价值是什么";
    const { document: notes } = createMarkdownRepresentations({
      content: formatShowNotesMarkdown(collapsedNotes), showNotes: true, mediaKind: "audio", durationSec: 1635,
      maxDepth: 100, maxNodes: 100_000, maxOutputBytes: 8_000_000, outputBudgetErrorCode: "TEST_BUDGET",
    });
    const showNotesOnly: MaterialRecord = {
      ...podcastMaterial,
      id: "b2c3d4e5f6071829",
      title: "vol.62 | 播客到底怎么赚钱？",
      byline: "赛博对话",
      publication: "赛博对话",
      mediaType: "text/x-quire-shownotes",
      primaryView: "shownotes",
      readyViews: ["shownotes"],
      views: [
        {
          id: "shownotes",
          label: "Show notes",
          url: "https://podcasts.apple.com/cn/podcast/id1?i=2",
          mediaType: "text/x-quire-shownotes",
          status: "ready",
        },
      ],
      extracted: {
        kind: "podcastEpisode",
        title: "vol.62 | 播客到底怎么赚钱？",
        publication: "赛博对话",
        date: "2026-11-24",
      },
      meta: {
        kind: "podcastEpisode",
        title: "vol.62 | 播客到底怎么赚钱？",
        publication: "赛博对话",
        date: "2026-11-24",
      },
      reader: { schema: notes.schema, payload: JSON.stringify(notes) },
      markdown: collapsedNotes,
      plain: collapsedNotes,
      media: {
        kind: "audio",
        provider: "podcast",
        streamUrl: "https://cdn.example.test/ep62.m4a",
        durationSec: 1635,
        transcriptOrigin: "absent",
      },
    };

    api.read = mockRead({
      getMaterial: vi.fn(async () => showNotesOnly),
      listAnnotations: vi.fn(async () => []),
      resolveImage: vi.fn(async (u: string) => u),
      getMediaState: vi.fn(async () => undefined),
      saveMediaState: vi.fn(async () => undefined),
      getUpdateState: vi.fn(async () => ({ phase: "idle" as const, current: "0.2.0" })),
    });

    render(
      <MaterialReader id={showNotesOnly.id} onOpenLink={() => undefined} onOpenMaterial={() => undefined} />,
    );
    await act(async () => {
      await flush();
      await flush();
    });

    // There is one declared publication and no creator slot.
    expect(screen.getAllByText("赛博对话")).toHaveLength(1);
    expect(api.read.recordReadingEvent).not.toHaveBeenCalled();

    // Structured headings and list items are rendered instead of one collapsed paragraph
    expect(screen.getByRole("heading", { name: "本期嘉宾" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "节目介绍" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "核心议题" })).toBeTruthy();

    const jumpBtn = screen.getByRole("button", { name: "04:08" });
    await act(async () => {
      fireEvent.click(jumpBtn);
      await flush();
    });
    expect(mediaStore.getState().playing).toBe(true);
    expect(mediaStore.getState().positionSec).toBe(248);
  });

  it("renders seek actions and speaker labels inside sectioned agent-refined transcripts and protects cached media behind a confirmation menu", async () => {
    const refinedP0 = "今天我们聊聊双十一最早是怎么从校园光棍节变成线上促销的。";
    const refinedP1 = "其实最早做打折专场的并不是电商平台，而是盛大游戏的点卡充值活动。";
    const refinedPlain = `促销起源\n\n${refinedP0}\n\n${refinedP1}`;
    const refinedMaterial: MaterialRecord = {
      ...podcastMaterial,
      id: "c3d4e5f60718293a",
      reader: normalizeTranscript([
        { startSec: 12, endSec: 45, text: refinedP0, speaker: "主持人" },
        { startSec: 45, endSec: 90, text: refinedP1, speaker: "嘉宾" },
      ], { mediaKind: "audio", preserveParagraphs: true, chapters: [{ title: "促销起源", startSec: 0 }] }).reader,
      markdown: `## 促销起源\n\n[00:12] **主持人**: ${refinedP0}\n\n[00:45] **嘉宾**: ${refinedP1}`,
      plain: refinedPlain,
      media: {
        kind: "audio",
        provider: "podcast",
        streamUrl: "https://cdn.example.test/ep-refined.m4a",
        durationSec: 4642,
        cachedBytes: 65_011_712,
        transcriptOrigin: "agent_refined",
      },
    };

    const removeMediaCache = vi.fn(async () => ({
      ...refinedMaterial,
      media: { ...refinedMaterial.media!, cachedBytes: undefined },
    }));

    api.read = mockRead({
      getMaterial: vi.fn(async () => refinedMaterial),
      getMaterialView: vi.fn(async (_id, view) =>
        view === "shownotes"
          ? {
              view: "shownotes" as const,
              mediaType: "text/x-quire-shownotes",
              reader: readerText("本期简介"),
              markdown: "本期简介",
              plain: "本期简介",
              readingMinutes: 1,
              quality: refinedMaterial.quality,
              problems: [],
            }
          : undefined,
      ),
      listAnnotations: vi.fn(async () => []),
      resolveImage: vi.fn(async (u: string) => u),
      getMediaState: vi.fn(async () => undefined),
      saveMediaState: vi.fn(async () => undefined),
      removeMediaCache,
      listTranscriptionJobs: vi.fn(async () => []),
      getUpdateState: vi.fn(async () => ({ phase: "idle" as const, current: "0.2.0" })),
    });

    const { container } = render(
      <MaterialReader id={refinedMaterial.id} onOpenLink={() => undefined} onOpenMaterial={() => undefined} />,
    );
    await act(async () => {
      await flush();
      await flush();
    });

    const article = container.querySelector<HTMLElement>("[data-reader-plan]")!;
    expect(within(article).getByRole("heading", { name: "促销起源" })).toBeTruthy();
    for (const [label, speaker, text] of [["00:12", "主持人", refinedP0], ["00:45", "嘉宾", refinedP1]] as const) {
      const turn = within(article).getByRole("button", { name: label }).closest("section")!;
      expect(within(turn).getByText(speaker)).toBeTruthy();
      expect(within(turn).getByText(text)).toBeTruthy();
    }

    // Clicking the cached checkmark opens a menu instead of immediately deleting the offline file
    const cachedBtn = screen.getByRole("button", { name: /Downloaded offline/i });
    await act(async () => {
      fireEvent.click(cachedBtn);
      await flush();
    });
    expect(removeMediaCache).not.toHaveBeenCalled();
    expect(screen.getByText(/Remove offline copy/i)).toBeTruthy();
  });
});
