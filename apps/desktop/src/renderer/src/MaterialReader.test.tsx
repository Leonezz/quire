// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { documentReadingPositionKey } from "@read/reader";
import { SplitGroup } from "@read/ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MaterialRecord } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { MaterialReader } from "./MaterialReader";
import { createPreviewM1 } from "./previewM1";
import { QueueView } from "./QueueView";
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

describe("MaterialReader publication views", () => {
  it("downloads the companion on the same record and keeps the abstract available when retrying", async () => {
    const paper: MaterialRecord = {
      ...article,
      meta: { kind: "conferencePaper", pages: "41-54", doi: "10.1234/example" },
      reader: { schema: "reader.document.v2", payload: JSON.stringify({
        type: "root", losses: [], children: [
          { type: "heading", depth: 2, children: [{ type: "text", value: "Abstract" }] },
          { type: "paragraph", children: [{ type: "text", value: "Original research." }] },
        ],
      }) },
      views: [...article.views, { id: "pdf", label: "PDF", url: url + ".pdf", mediaType: "application/pdf", status: "available" }],
    };
    vi.mocked(api.read.getMaterial).mockResolvedValue(paper);
    vi.mocked(api.read.fetchMaterialView).mockResolvedValue({ ok: false, code: "NETWORK", message: "Offline" });
    const openLink = vi.fn();
    const { container } = render(<MaterialReader id={id} onOpenLink={openLink} onOpenMaterial={vi.fn()} />);
    await act(flush);
    const header = container.querySelector(".reader-header")!;
    expect(header.textContent).toContain("pp. 41–54");
    expect(header.textContent).not.toContain("1 min");
    fireEvent.click(screen.getByRole("button", { name: "Download & read PDF" }));
    await act(flush);
    expect(api.read.fetchMaterialView).toHaveBeenCalledExactlyOnceWith(id, "pdf");
    expect(screen.getByText("Original research.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry PDF" }));
    await act(flush);
    expect(api.read.fetchMaterialView).toHaveBeenCalledTimes(2);
    expect(openLink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link", { name: /Open original/ }));
    expect(openLink).toHaveBeenCalledExactlyOnceWith(url);
  });
});

describe("MaterialReader progress", () => {
  it("respects a deliberate return to the top when reopening an unfinished article", async () => {
    expect(rememberReadingProgress(id, "document", 0, false)).toBeUndefined();
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(500);
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1500);
    const open = async () => {
      const view = render(<MaterialReader id={id} onOpenLink={vi.fn()} onOpenMaterial={vi.fn()} />);
      await act(flush);
      return { ...view, viewport: view.container.querySelector<HTMLElement>(".reader-viewport")! };
    };
    const first = await open();
    fireEvent.wheel(first.viewport);
    for (const top of [740, 4, 0]) {
      first.viewport.scrollTop = top;
      fireEvent.scroll(first.viewport);
    }
    first.unmount();
    const { result } = renderHook(() => useReadingProgress().get(id));
    expect(result.current).toMatchObject({ fraction: 0, finished: false });
    expect((await open()).viewport.scrollTop).toBe(0);
    expect(api.read.recordReadingEvent).not.toHaveBeenCalled();
  });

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

  it("opens a finished Read Later article at the beginning and tracks the second pass", async () => {
    const preview = createPreviewM1({ getMaterial: async (mid) => ({ ...article, id: mid }), listMaterials: async () => [] });
    const item = (await preview.listInbox()).find((row) => row.materialId)!;
    const mid = item.materialId!;
    api.read = mockRead({ ...preview, getMaterial: async () => ({ ...article, id: mid }), listAnnotations: async () => [] });
    await preview.decideItem(item.id, "queue");
    await preview.readItem(item.id);
    await preview.recordReadingEvent("finished", mid);
    rememberReadingProgress(mid, "document", 1, true);
    localStorage.setItem(documentReadingPositionKey(`${mid}:web`), JSON.stringify({ version: 1, top: 1000, scrollHeight: 1500, progress: 1 }));
    const summary = renderHook(() => useReadingProgress().get(mid));
    const shell = { listToolbar: null, trailing: null, agentPanel: undefined };
    const queue = async () => (
      <SplitGroup id="content" aria-label="Content">
        <QueueView items={await preview.listQueue()} selectedId={item.id} onSelect={vi.fn()} refresh={async () => undefined} onOpenLink={vi.fn()} onOpenMaterial={vi.fn()} shell={shell} />
      </SplitGroup>
    );
    const view = render(await queue());
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Read again/ })); await flush(); });
    view.rerender(await queue());
    expect(screen.getByRole("grid", { name: "Continue" })).toBeTruthy();
    const viewport = view.container.querySelector<HTMLElement>(".reader-viewport")!;
    expect(viewport.scrollTop).toBe(0);
    Object.defineProperties(viewport, { clientHeight: { value: 500 }, scrollHeight: { value: 1500 } });
    fireEvent.wheel(viewport);
    viewport.scrollTop = 490;
    fireEvent.scroll(viewport);
    expect(summary.result.current).toMatchObject({ fraction: 0.49, finished: false });
    expect((await preview.readingStats()).finishedThisWeek).toBe(1);
    view.unmount();
    summary.unmount();
    forgetReadingProgress([mid]);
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

  it("renders initialMaterial immediately without showing Opening while getMaterial is pending", async () => {
    let resolveGet: ((record: MaterialRecord | undefined) => void) | undefined;
    const getMaterial = vi.fn(() => new Promise<MaterialRecord | undefined>((resolve) => { resolveGet = resolve; }));
    api.read = mockRead({ getMaterial, listAnnotations: vi.fn(async () => []) });
    const { container } = render(<MaterialReader id={id} initialMaterial={article} onOpenLink={vi.fn()} onOpenMaterial={vi.fn()} />);
    expect(screen.queryByText("Opening…")).toBeNull();
    expect(container.querySelector(".reader-viewport")).toBeTruthy();
    expect(getMaterial).toHaveBeenCalledWith(id);
    await act(async () => { resolveGet?.(article); await flush(); });
    expect(screen.queryByText("Opening…")).toBeNull();
    expect(container.querySelector(".reader-viewport")).toBeTruthy();
  });
});
