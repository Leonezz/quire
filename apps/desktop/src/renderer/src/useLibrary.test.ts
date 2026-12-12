// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaterialSummary, MediaState } from "../../shared/contracts";
import { read } from "./api";
import { forgetReadingProgress, importPlaybackPositions, rememberReadingProgress, useReadingProgress } from "./readingProgress";
import { deferred } from "./testApi";
import { filterOf, inCut, inProgress, useLibrary } from "./useLibrary";

const material = (over: Partial<MaterialSummary>): MaterialSummary => ({
  id: "m", url: "https://example.org", title: "T", fetchedAt: "2026-01-01T00:00:00Z", readingMinutes: 3, origin: "web", mediaType: "text/html",
  quality: { completeness: "declared_full", conformance: "conformant", identityConfidence: "strong", safety: "safe", warnings: [] }, tags: [], kind: "webpage", readyViews: ["web"], ...over,
});

describe("upgrading saved playback positions", () => {
  const ids = ["older", "newer", "done", "current", "unplayed", "unknown", "undated", "missing"];
  const library = ids.slice(0, -1).map(id => material({ id, kind: "podcastEpisode" }));
  const position = (materialId: string, positionSec = 24, updatedAt = "2026-10-17T01:00:00Z"): MediaState =>
    ({ materialId, positionSec, durationSec: 100, playbackSpeed: 1, updatedAt });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    forgetReadingProgress(ids);
    localStorage.clear();
  });

  it("waits for an unfiltered library and restores only unfinished playback in original recency order, once", async () => {
    const list = vi.spyOn(read, "listPlaybackPositions").mockResolvedValue([
      position("older"), position("newer", 44, "2026-11-19T04:00:00Z"), position("done", 90),
      position("unplayed", 0), { ...position("unknown"), durationSec: undefined },
      position("undated", 5, "broken"), position("missing"),
    ]);
    vi.spyOn(read, "queryLibrary").mockResolvedValue(library);
    vi.spyOn(read, "listTags").mockResolvedValue([]);
    const { result, rerender } = renderHook((tag: string | undefined) => {
      const loaded = useLibrary({ cut: tag ? "all" : "continue", tag });
      const progress = useReadingProgress();
      return { ...loaded, progress, rows: inProgress(loaded.materials, progress) };
    }, { initialProps: "narrow" as string | undefined });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(list).not.toHaveBeenCalled();
    rerender(undefined);
    await waitFor(() => expect(result.current.rows.map(row => row.id)).toEqual(["newer", "older"]));
    expect(result.current.progress.size).toBe(2);
    expect(result.current.progress.get("newer")).toMatchObject({ fraction: 0.44, finished: false, kind: "media" });
    await act(async () => {
      forgetReadingProgress(["older"]);
      await result.current.refresh();
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(result.current.progress.has("older")).toBe(false);
  });

  it("retries persistence even when the imported entry is already available in memory", async () => {
    const api = { listPlaybackPositions: vi.fn().mockResolvedValue([position("older")]) };
    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => { throw new Error("quota"); });
    await importPlaybackPositions(library, api);
    expect(localStorage.getItem("read:progress:v1")).toBeNull();
    await importPlaybackPositions(library, api);
    expect(JSON.parse(localStorage.getItem("read:progress:v1")!).older.fraction).toBe(0.24);
    await importPlaybackPositions(library, api);
    expect(api.listPlaybackPositions).toHaveBeenCalledTimes(2);
  });

  it("retries a failed read without overwriting a live position, a completion or an explicit restart", async () => {
    const pending = deferred<MediaState[]>();
    const api = { listPlaybackPositions: vi.fn().mockRejectedValueOnce(new Error("busy")).mockReturnValueOnce(pending.promise) };
    rememberReadingProgress("done", "media", 1, true);
    await importPlaybackPositions(library, api);
    const attempt = importPlaybackPositions(library, api);
    forgetReadingProgress(["older"]);
    rememberReadingProgress("current", "media", 0.72, false);
    pending.resolve(["done", "older", "current", "newer"].map(id => position(id)));
    await attempt;
    const { result } = renderHook(() => useReadingProgress());
    expect(result.current.get("done")?.finished).toBe(true);
    expect(result.current.has("older")).toBe(false);
    expect(result.current.get("current")?.fraction).toBe(0.72);
    expect(result.current.get("newer")?.fraction).toBe(0.24);
  });
});

describe("library cuts", () => {
  it("continues the last active material first, without unmounting an open reader on completion", () => {
    const list = ["read", "listening", "unread", "done"].map(id => material({ id }));
    const progress = new Map([
      ["read", { kind: "document", fraction: 0.9, updatedAt: 4, finished: false }],
      ["listening", { kind: "media", fraction: 0.2, updatedAt: 5, finished: false }],
      ["done", { kind: "document", fraction: 1, updatedAt: 6, finished: true }],
    ] as const);
    expect(inProgress(list, progress).map(m => m.id)).toEqual(["listening", "read"]);
    expect(inProgress(list, progress, "done").map(m => m.id)).toEqual(["done", "listening", "read"]);
    expect(inProgress(list, progress, "unread")).toHaveLength(2);
  });
  it("puts web, blog, newsletter, news and markdown files under Articles", () => {
    expect(inCut(material({ kind: "blogPost" }), "articles")).toBe(true);
    expect(inCut(material({ kind: "document", mediaType: "text/markdown", origin: "file" }), "articles")).toBe(true);
    expect(inCut(material({ kind: "preprint" }), "articles")).toBe(false);
    expect(inCut(material({ kind: "note", origin: "agent" }), "articles")).toBe(false);
  });
  it("puts preprints, journal and conference papers and PDFs under Papers", () => {
    expect(inCut(material({ kind: "journalArticle" }), "papers")).toBe(true);
    expect(inCut(material({ kind: "document", mediaType: "application/pdf", origin: "file" }), "papers")).toBe(true);
    expect(inCut(material({ kind: "webpage" }), "papers")).toBe(false);
  });
  it("puts podcast episodes under Podcasts and video recordings under Videos", () => {
    expect(inCut(material({ kind: "podcastEpisode" }), "podcasts")).toBe(true);
    expect(inCut(material({ kind: "podcastEpisode" }), "articles")).toBe(false);
    expect(inCut(material({ kind: "videoRecording" }), "videos")).toBe(true);
    expect(inCut(material({ kind: "videoRecording" }), "podcasts")).toBe(false);
  });
  it("maps the sort and the focus onto the engine's filter", () => {
    expect(filterOf({ cut: "artifacts", tag: undefined }, "oldest", " ")).toEqual({ kind: "artifact", sort: "fetched" });
    expect(filterOf({ cut: "all", tag: "react" }, "title", "hooks")).toEqual({ kind: "all", sort: "title", tag: "react", query: "hooks" });
  });
});
