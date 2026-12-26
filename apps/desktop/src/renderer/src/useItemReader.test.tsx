// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { documentReadingPositionKey } from "@read/reader";
import { loadReaderState, readerStateKey, saveReaderState } from "@read/reader-pdf";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemRecord, MaterialRecord } from "../../shared/contracts";
import { mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { neighbourOf, useItemReader } from "./useItemReader";
import { forgetReadingProgress, rememberReadingProgress, useReadingProgress } from "./readingProgress";

const item = (id: string): ItemRecord => ({ id, sourceId: "s", sourceTitle: "S", sourceKind: "feed", title: id, gist: "", link: `https://x/${id}`, publishedAt: "2026-09-18T00:00:00.000Z", fetchedAt: "2026-09-18T00:00:00.000Z", readingMinutes: 1, signals: {}, summaryOnly: false });

function setup(selectedId: string, finished: ItemRecord[] = []) {
  const onSelect = vi.fn();
  const refresh = vi.fn(async () => undefined);
  const hook = renderHook(() => useItemReader({ orderedIds: ["a", "b", "c"], selectedId, onSelect, refresh, finished, leavesOnRead: true, leavesOnKeep: true, shortcuts: { q: "queue", e: "dismiss" } }));
  return { ...hook, onSelect, refresh };
}

afterEach(() => { forgetReadingProgress(["m1"]); localStorage.clear(); vi.restoreAllMocks(); });

describe("neighbourOf", () => {
  it("lands on the next row, or the previous one for the last row", () => {
    expect(neighbourOf(["a", "b", "c"], "a")).toBe("b");
    expect(neighbourOf(["a", "b", "c"], "c")).toBe("b");
    expect(neighbourOf(["a"], "a")).toBeUndefined();
    expect(neighbourOf(["a", "b"], "zzz")).toBe("a");
  });
});

describe("useItemReader", () => {
  it("moves the selection to the neighbour after a decision and refreshes", async () => {
    api.read = mockRead({ decideItem: vi.fn(async (id: string) => ({ ...item(id), queuedAt: "now" })) });
    const { result, onSelect, refresh } = setup("a");
    await act(async () => { await result.current.decide("a", "queue"); });
    expect(api.read.decideItem).toHaveBeenCalledWith("a", "queue");
    expect(onSelect).toHaveBeenCalledWith("b");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(result.current.decisionError).toBeUndefined();
  });

  it("scopes a failed decision to its item and clears it when the selection changes", async () => {
    api.read = mockRead({ decideItem: vi.fn(async () => { throw new Error("engine says no"); }) });
    const { result, onSelect } = setup("a");
    await act(async () => { await result.current.decide("a", "dismiss"); });
    expect(result.current.decisionError).toEqual({ itemId: "a", message: "engine says no" });
    // The selection did not move: the decision did not go through.
    expect(onSelect).not.toHaveBeenCalled();
    act(() => { result.current.select("b"); });
    expect(onSelect).toHaveBeenCalledWith("b");
    expect(result.current.decisionError).toBeUndefined();
  });

  it("opens the reader on Read now and moves on when the item leaves the list", async () => {
    const material = { id: "m1", title: "One" } as MaterialRecord;
    api.read = mockRead({ readItem: vi.fn(async () => ({ ok: true as const, material })) });
    const { result, onSelect } = setup("b");
    await act(async () => { await result.current.readNow("b"); });
    expect(api.read.readItem).toHaveBeenCalledWith("b", false);
    expect(result.current.reading).toEqual({ itemId: "b", materialId: "m1", material });
    expect(onSelect).toHaveBeenCalledWith("c");
  });

  it("rewinds only the requested material on Read again and accepts progress for the next pass", async () => {
    const doc = documentReadingPositionKey("m1:web:test-output-identity");
    const other = documentReadingPositionKey("m10:web:test-output-identity");
    localStorage.setItem(doc, "old");
    localStorage.setItem(other, "keep");
    const pdf = readerStateKey("m1:pdf");
    saveReaderState(pdf, { ...loadReaderState(pdf), page: 12, pageOffset: 0.85, zoom: 1.75, rotation: 90 });
    rememberReadingProgress("m1", "document", 1, true);
    const summary = renderHook(() => useReadingProgress().get("m1"));
    api.read = mockRead({ readItem: vi.fn(async () => ({ ok: true as const, material: { id: "m1" } as MaterialRecord })) });
    const { result } = setup("b", [item("b")]);
    await act(async () => { await result.current.readNow("b"); });
    expect(api.read.readItem).toHaveBeenCalledWith("b", true);
    expect(localStorage.getItem(doc)).toBeNull();
    expect(localStorage.getItem(other)).toBe("keep");
    expect(loadReaderState(pdf)).toMatchObject({ page: 1, pageOffset: 0, zoom: 1.75, rotation: 90 });
    expect(summary.result.current).toBeUndefined();
    act(() => { rememberReadingProgress("m1", "document", 0.49, false); });
    expect(summary.result.current).toMatchObject({ fraction: 0.49, finished: false });
  });

  it("keeps the old position and completion on failed restart and normal reopen", async () => {
    const key = documentReadingPositionKey("m1:markdown");
    localStorage.setItem(key, "keep");
    rememberReadingProgress("m1", "document", 1, true);
    const summary = renderHook(() => useReadingProgress().get("m1"));
    api.read = mockRead({ readItem: async (_id, restart) => restart
      ? { ok: false, code: "X", message: "offline" }
      : { ok: true, material: { id: "m1" } as MaterialRecord } });
    const { result } = setup("b", [item("b")]);
    await act(async () => { await result.current.readNow("b"); });
    expect(result.current.failure?.message).toBe("offline");
    await act(async () => { await result.current.readNow("a"); });
    expect(result.current.reading?.materialId).toBe("m1");
    expect(localStorage.getItem(key)).toBe("keep");
    expect(summary.result.current?.finished).toBe(true);
  });

  it("keeps a read failure on the item it belongs to", async () => {
    api.read = mockRead({ readItem: vi.fn(async () => ({ ok: false as const, code: "X", message: "no engine" })) });
    const { result } = setup("a");
    await act(async () => { await result.current.readNow("a"); });
    expect(result.current.failure).toEqual({ itemId: "a", message: "no engine", action: "read" });
    expect(result.current.reading).toBeUndefined();
  });

  it("exposes autoReading, lets closeReader suppress it, reopens via readNow without calling readItem, and clears suppression on select", async () => {
    const readItem = vi.fn();
    api.read = mockRead({ readItem });
    const onSelect = vi.fn();
    const refresh = vi.fn(async () => undefined);
    const autoReading = { itemId: "a", materialId: "m-auto" };
    const { result } = renderHook(() => useItemReader({
      orderedIds: ["a", "b"],
      selectedId: "a",
      onSelect,
      refresh,
      leavesOnRead: false,
      leavesOnKeep: false,
      shortcuts: {},
      autoReading,
    }));

    expect(result.current.reading).toEqual(autoReading);

    act(() => { result.current.closeReader(); });
    expect(result.current.reading).toBeUndefined();

    await act(async () => { await result.current.readNow("a"); });
    expect(result.current.reading).toEqual(autoReading);
    expect(readItem).not.toHaveBeenCalled();

    act(() => { result.current.closeReader(); });
    expect(result.current.reading).toBeUndefined();

    act(() => { result.current.select("b"); });
    expect(onSelect).toHaveBeenCalledWith("b");
    expect(result.current.reading).toEqual(autoReading);
  });
});
