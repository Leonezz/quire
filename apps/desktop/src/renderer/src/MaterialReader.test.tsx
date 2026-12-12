// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MaterialRecord } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { MaterialReader } from "./MaterialReader";
import { forgetReadingProgress, rememberReadingProgress, useReadingProgress } from "./readingProgress";

const id = "0123456789abcdef";
const meta = { kind: "webpage" as const, title: "An article" };
const url = "https://example.test/article";
const article: MaterialRecord = {
  id, url, finalUrl: url, title: meta.title, fetchedAt: "2026-09-18T00:00:00Z",
  origin: "web", tags: [], kind: "webpage", problems: [], extracted: meta, meta,
  views: [{ id: "web", label: "Web", url, mediaType: "text/html", status: "ready" }],
  primaryView: "web", readyViews: ["web"], mediaType: "text/html", readingMinutes: 1, markdown: "A short article.",
  quality: { completeness: "declared_full", conformance: "conformant", identityConfidence: "strong", safety: "safe", warnings: [] },
};

beforeEach(() => {
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { cb(0); return 1; });
  api.read = mockRead({
    getMaterial: vi.fn(async () => article),
    listAnnotations: vi.fn(async () => []),
    recordReadingEvent: vi.fn(async () => ({ id: "e", kind: "finished" as const, ref: id, at: "" })),
  });
});

afterEach(() => {
  cleanup();
  forgetReadingProgress([id]);
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("MaterialReader progress", () => {
  it("ignores mounting a short article and restoring a position, then records genuine scrolling and finishes once", async () => {
    const { result } = renderHook(() => useReadingProgress().get(id));
    const { container } = render(<MaterialReader id={id} onOpenLink={vi.fn()} onOpenMaterial={vi.fn()} />);
    await act(flush);
    const viewport = container.querySelector<HTMLElement>(".reader-viewport")!;
    expect(api.read.recordReadingEvent).not.toHaveBeenCalled();
    Object.defineProperties(viewport, { clientHeight: { value: 500 }, scrollHeight: { value: 1500 } });
    const scroll = (top: number) => { viewport.scrollTop = top; fireEvent.scroll(viewport); };
    scroll(970);
    expect(result.current).toBeUndefined();
    expect(api.read.recordReadingEvent).not.toHaveBeenCalled();
    fireEvent.wheel(viewport);
    scroll(450);
    expect(result.current).toMatchObject({ kind: "document", fraction: 0.45, finished: false, updatedAt: expect.any(Number) });
    scroll(950);
    scroll(600);
    scroll(980);
    expect(result.current?.finished).toBe(true);
    expect(api.read.recordReadingEvent).toHaveBeenCalledExactlyOnceWith("finished", id);
  });

  it("keeps playback ahead of transcript scrolling, including after a restart, until the item is deleted", async () => {
    rememberReadingProgress(id, "document", 0.96, true);
    const entry = rememberReadingProgress(id, "media", 0.25, false);
    expect(entry?.finished).toBe(false);
    expect(rememberReadingProgress(id, "document", 1, true)).toBeUndefined();
    vi.resetModules();
    const restored = await import("./readingProgress");
    const { result } = renderHook(() => restored.useReadingProgress().get(id));
    expect(result.current).toEqual(entry);
    act(() => { restored.forgetReadingProgress([id]); });
    expect(result.current).toBeUndefined();
  });
});
