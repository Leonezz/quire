// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { documentReadingPositionKey } from "@read/reader";
import { parseLocator } from "@read/content/locator";
import { SplitGroup } from "@read/ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MaterialRecord, ReaderLink } from "../../shared/contracts";
import { prepareReaderOutput } from "../../shared/reader-output";
import { readerFor, readerText } from "./testContent";
import { DEFAULT_PREFS, loadPrefs, setReadingPrefs } from "./readingPrefs";
import { deferred, flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { MaterialReader } from "./MaterialReader";
import { InboxView } from "./InboxView";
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
  primaryView: "web", readyViews: ["web"], mediaType: "text/html", readingMinutes: 1, reader: readerText("A short article."), markdown: "A short article.",
  quality: { completeness: "declared_full", conformance: "conformant", identityConfidence: "strong", safety: "safe", warnings: [] },
};

function positionKey(id: string, reader: MaterialRecord["reader"]) {
  const output = prepareReaderOutput(reader);
  if (!output.ok) throw new Error(output.reason);
  return documentReadingPositionKey([id, "web", output.plan.key.outputIdentity].join(":"));
}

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
  setReadingPrefs(DEFAULT_PREFS);
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("MaterialReader publication views", () => {
  it("switches content policy on the same revision and allows local expansion in focused mode", async () => {
    const reader = readerFor([{
      id: "extra", func: "q.disclosure", summary: [{ id: "summary", func: "text", text: "More details" }],
      body: [{ id: "paragraph", func: "par", body: [{ id: "text", func: "text", text: "Original details." }] }],
    }]);
    const focused = prepareReaderOutput(reader);
    const full = prepareReaderOutput(reader, { policy: "full" });
    if (!focused.ok || !full.ok) throw new Error("Invalid reader output");
    expect(full.plan.key.revision).toBe(focused.plan.key.revision);
    expect(full.plan.key.projectionId).not.toBe(focused.plan.key.projectionId);

    vi.mocked(api.read.getMaterial).mockResolvedValue({ ...article, reader });
    const { container } = render(<MaterialReader id={id} onOpenLink={vi.fn()} onOpenMaterial={vi.fn()} />);
    await act(flush);
    const disclosure = () => container.querySelector<HTMLDetailsElement>(".reader-plan details")!;
    expect(disclosure().open).toBe(false);
    fireEvent.click(screen.getByText("More details"));
    expect(disclosure().open).toBe(true);
    fireEvent.click(screen.getByText("More details"));
    expect(disclosure().open).toBe(false);

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Reading settings" })); await flush(); });
    const choose = async (name: string) => {
      const choice = screen.getByRole("radio", { name });
      await act(async () => { fireEvent.click(choice); await flush(); });
      expect(choice.getAttribute("aria-checked")).toBe("true");
    };
    await choose("Full");
    expect(disclosure().open).toBe(true);
    expect(loadPrefs()).toMatchObject({ contentPolicy: "full", focus: false });
    await choose("Focused");
    expect(disclosure().open).toBe(false);
    expect(loadPrefs().contentPolicy).toBe("focus");
    expect(disclosure().textContent).toContain("Original details.");
    expect(api.read.getMaterial).toHaveBeenCalledTimes(1);
  });

  it("downloads the companion on the same record and keeps the abstract available when retrying", async () => {
    const paper: MaterialRecord = {
      ...article,
      meta: { kind: "conferencePaper", pages: "41-54", doi: "10.1234/example" },
      reader: readerFor([
        { id: "heading", func: "heading", level: 2, body: [{ id: "heading-text", func: "text", text: "Abstract" }] },
        { id: "par", func: "par", body: [{ id: "body-text", func: "text", text: "Original research." }] },
      ], {
        meta: { id: "meta", extent: "abstract", workKind: "paper",
          companions: [{ kind: "pdf", name: "Download & read PDF", dest: { kind: "url", url: url + ".pdf" } }] },
      }),
      views: [...article.views, { id: "pdf", label: "PDF", url: url + ".pdf", mediaType: "application/pdf", status: "available" }],
    };
    vi.mocked(api.read.getMaterial).mockResolvedValue(paper);
    vi.mocked(api.read.fetchMaterialView).mockResolvedValue({ ok: false, code: "NETWORK", message: "Offline" });
    const openLink = vi.fn();
    const { container } = render(<MaterialReader id={id} onOpenLink={openLink} onOpenMaterial={vi.fn()} />);
    await act(flush);
    const header = container.querySelector(".reader-header")!;
    expect(header.textContent).toContain("pp. 41-54");
    expect(header.textContent).toContain("1 min");
    fireEvent.click(screen.getByRole("button", { name: "Download & read PDF" }));
    await act(flush);
    expect(api.read.fetchMaterialView).toHaveBeenCalledExactlyOnceWith(id, "pdf");
    expect(screen.getByText("Original research.")).toBeTruthy();
    expect(screen.getByText("PDF download failed. Try again.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Download & read PDF" }));
    await act(flush);
    expect(api.read.fetchMaterialView).toHaveBeenCalledTimes(2);
    expect(openLink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link", { name: /Open original/ }));
    expect(openLink).toHaveBeenCalledExactlyOnceWith(url);
  });
});

describe("links in the reader", () => {
  const secondUrl = "https://example.test/linked";
  const otherUrl = "https://example.test/stored";
  const link = (id: string, name: string, url: string) => ({
    func: "link" as const, id, name, dest: { kind: "url" as const, url }, purpose: "navigate" as const,
    body: [{ id: id + "-text", func: "text" as const, text: name }],
  });
  const source = { ...article, reader: readerFor([{ id: "sources", func: "par", body: [
    link("more", "Read more", secondUrl), { id: "break", func: "text", text: " · " }, link("cited", "Also cited", otherUrl),
  ] }]), markdown: `[Read more](${secondUrl}) · [Also cited](${otherUrl})` };
  const linked = { ...article, reader: readerFor([
    { id: "intro", func: "par", body: [{ id: "text", func: "text", text: "A linked paragraph." }] },
    { id: "reference", func: "par", body: [link("ref", "Another reference", otherUrl)] },
  ]), title: "Linked article", id: "aaaaaaaaaaaaaaaa", url: secondUrl, finalUrl: secondUrl, markdown: `A linked paragraph.\n\n[Another reference](${otherUrl})` };
  const other = { ...article, reader: readerText("From my library."), title: "Already saved", id: "bbbbbbbbbbbbbbbb", url: otherUrl, finalUrl: otherUrl, markdown: "From my library." };
  const preview = { material: linked, previewId: "preview-one" };
  const press = async (name: string | RegExp) => {
    fireEvent.click(screen.getByRole("button", { name }));
    await act(flush);
  };
  const follow = async (label: string | RegExp) => {
    fireEvent.click(screen.getByRole("link", { name: label }));
    await act(flush);
  };
  const viewport = () => document.querySelector<HTMLElement>(".reader-viewport")!;
  const scroll = (top: number) => {
    const node = viewport();
    Object.defineProperties(node, { clientHeight: { value: 500 }, scrollHeight: { value: 1500 } });
    fireEvent.wheel(node);
    node.scrollTop = top;
    fireEvent.scroll(node);
  };
  async function mount() {
    vi.mocked(api.read.getMaterial).mockImplementation(async (key) => key === id ? source : key === linked.id ? linked : other);
    vi.mocked(api.read.previewUrl).mockImplementation(async (target) => target === secondUrl ? preview : { material: other });
    vi.mocked(api.read.discardPreview).mockResolvedValue(undefined);
    vi.mocked(api.read.savePreview).mockResolvedValue(linked);
    const props = { onOpenLink: vi.fn(), onOpenMaterial: vi.fn(), onBack: vi.fn() };
    const rendered = render(<MaterialReader id={id} {...props} />);
    await act(flush);
    return { ...rendered, ...props };
  }

  it("keeps a local history with distinct positions and no library or progress writes for a new link", async () => {
    const reader = await mount();
    const { result } = renderHook(() => useReadingProgress().get(linked.id));
    scroll(411);
    await follow("Read more");
    expect(screen.getByText("A linked paragraph.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save to library" })).toBeTruthy();
    expect(api.read.getMaterial).not.toHaveBeenCalledWith(linked.id);
    expect(api.read.listAnnotations).not.toHaveBeenCalledWith(linked.id);
    scroll(980);
    await follow("Another reference");
    expect(screen.getByText("From my library.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save to library" })).toBeNull();
    expect(api.read.listAnnotations).toHaveBeenCalledWith(other.id);
    expect(api.read.recordReadingEvent).not.toHaveBeenCalled();
    expect(result.current).toBeUndefined();
    expect(localStorage.getItem(positionKey(linked.id, linked.reader))).toBeNull();
    await press(/Back to Linked article/);
    expect(viewport().scrollTop).toBe(980);
    fireEvent.keyDown(document.body, { metaKey: true, key: "[" });
    await act(flush);
    expect(viewport().scrollTop).toBe(411);
    fireEvent.keyDown(document.body, { ctrlKey: true, key: "]" });
    await act(flush);
    expect(viewport().scrollTop).toBe(980);
    fireEvent.keyDown(document.body, { key: "Escape" });
    await act(flush);
    expect(reader.onBack).not.toHaveBeenCalled();
    expect(reader.onOpenMaterial).not.toHaveBeenCalled();
    expect(reader.onOpenLink).not.toHaveBeenCalled();
    expect(api.read.previewUrl).toHaveBeenCalledTimes(2);
    expect(api.read.openUrl).not.toHaveBeenCalled();
    expect(api.read.savePreview).not.toHaveBeenCalled();
    expect(api.read.discardPreview).not.toHaveBeenCalled();
    await follow("Also cited");
    expect(api.read.discardPreview).toHaveBeenCalledExactlyOnceWith(preview.previewId);
    expect((screen.getByRole("button", { name: /Forward to/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("refreshes the source without applying pixel offsets from an older output revision", async () => {
    const listeners = new Set<() => void>();
    api.read.onLibraryChanged = (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    };
    await mount();
    scroll(411);
    await follow("Read more");
    vi.mocked(api.read.getMaterial).mockResolvedValue({ ...source, reader: readerText("Revised article."), markdown: "Revised article." });
    act(() => { for (const notify of listeners) notify(); });
    expect(screen.getByText("A linked paragraph.")).toBeTruthy();
    expect(api.read.getMaterial).not.toHaveBeenCalledWith(linked.id);
    await press(/Back to An article/);
    expect(screen.getByText("Revised article.")).toBeTruthy();
    expect(viewport().scrollTop).toBe(0);
  });

  it("keeps deliberate browser gestures external and handles errors without leaving the article", async () => {
    const reader = await mount();
    fireEvent.click(screen.getByRole("link", { name: "Read more" }), { metaKey: true });
    fireEvent.click(screen.getByRole("link", { name: "Read more" }), { ctrlKey: true });
    expect(reader.onOpenLink).toHaveBeenCalledTimes(2);
    expect(api.read.previewUrl).not.toHaveBeenCalled();
    vi.mocked(api.read.previewUrl).mockRejectedValueOnce(new Error("Not an article")).mockRejectedValueOnce(new Error("Offline"));
    await follow("Read more");
    expect(screen.getByRole("alert").textContent).toContain("Not an article");
    expect(reader.onOpenLink).toHaveBeenCalledTimes(2);
    await press("Open in browser");
    expect(reader.onOpenLink).toHaveBeenLastCalledWith(secondUrl);
    await follow("Read more");
    await press("Retry");
    expect(screen.getByText("A linked paragraph.")).toBeTruthy();
    await follow(/Open original/);
    expect(reader.onOpenLink).toHaveBeenCalledTimes(4);
    expect(api.read.previewUrl).toHaveBeenCalledTimes(3);
    reader.unmount();
    expect(api.read.discardPreview).toHaveBeenCalledExactlyOnceWith(preview.previewId);
  });

  it("discards a late result after cancellation or a row change", async () => {
    const reader = await mount();
    const first = deferred<ReaderLink>();
    const second = deferred<ReaderLink>();
    vi.mocked(api.read.previewUrl).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await follow("Read more");
    await press("Cancel opening link");
    await follow("Read more");
    await act(async () => { first.resolve(preview); await flush(); });
    expect(screen.getByRole("link", { name: "Read more" })).toBeTruthy();
    reader.rerender(<MaterialReader id={other.id} onOpenLink={reader.onOpenLink} onOpenMaterial={reader.onOpenMaterial} />);
    await act(async () => { second.resolve({ ...preview, previewId: "late" }); await flush(); });
    expect(screen.getByText("From my library.")).toBeTruthy();
    expect(api.read.discardPreview).toHaveBeenNthCalledWith(1, preview.previewId);
    expect(api.read.discardPreview).toHaveBeenNthCalledWith(2, "late");
  });

  it.each(["Inbox", "Read Later"])("returns to the original %s item without repeating any inbox action", async (scope) => {
    const item = (await createPreviewM1({ getMaterial: async () => source, listMaterials: async () => [] }).listInbox())[0]!;
    const props = {
      items: [item], selectedId: item.id, onSelect: vi.fn(), refresh: vi.fn(async () => undefined),
      onOpenLink: vi.fn(), onOpenMaterial: vi.fn(), shell: { listToolbar: null, trailing: null, agentPanel: undefined },
    };
    vi.mocked(api.read.getMaterial).mockResolvedValue(source);
    vi.mocked(api.read.readItem).mockResolvedValue({ ok: true, material: source });
    vi.mocked(api.read.previewUrl).mockResolvedValue(preview);
    vi.mocked(api.read.discardPreview).mockResolvedValue(undefined);
    render(<SplitGroup id="content" aria-label="Content">
      {scope === "Inbox" ? <InboxView {...props} empty="Empty" /> : <QueueView {...props} />}
    </SplitGroup>);
    fireEvent.keyDown(document.body, { key: "Enter" });
    await act(flush);
    scroll(338);
    await follow("Read more");
    scroll(981);
    fireEvent.keyDown(document.body, { key: "Escape" });
    await act(flush);
    expect(viewport().scrollTop).toBe(338);
    expect(api.read.readItem).toHaveBeenCalledTimes(1);
    expect(api.read.recordReadingEvent).not.toHaveBeenCalled();
    expect(api.read.decideItem).not.toHaveBeenCalled();
    expect(api.read.keepItem).not.toHaveBeenCalled();
    expect(props.onOpenMaterial).not.toHaveBeenCalled();
    expect(props.onOpenLink).not.toHaveBeenCalled();
    expect(props.refresh).toHaveBeenCalledTimes(1);
  });

  it("saves the preview in place and retains its location when the first save fails", async () => {
    await mount();
    await follow("Read more");
    scroll(450);
    const before = viewport();
    vi.mocked(api.read.savePreview).mockRejectedValueOnce(new Error("Disk full"));
    await press("Save to library");
    expect(screen.getByRole("alert").textContent).toContain("Disk full");
    expect(api.read.discardPreview).not.toHaveBeenCalled();
    await press("Retry");
    expect(api.read.savePreview).toHaveBeenCalledWith(preview.previewId, linked.id);
    expect(api.read.discardPreview).toHaveBeenCalledExactlyOnceWith(preview.previewId);
    expect(screen.queryByRole("button", { name: "Save to library" })).toBeNull();
    expect(viewport()).toBe(before);
    expect(viewport().scrollTop).toBe(450);
    expect(api.read.recordReadingEvent).not.toHaveBeenCalled();
  });

  it.each([
    ["Add a note", "none"], ["Highlight yellow", "none"],
    ["Add a note", "article"], ["Add a note", "annotation"],
  ])("keeps the selection for %s and uses the final library id (failure: %s)", async (action, failure) => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 50, 800, 840));
    vi.mocked(api.read.saveAnnotation).mockImplementation(async (a) => a);
    await mount();
    await follow("Read more");
    const range = document.createRange();
    range.getBoundingClientRect = () => new DOMRect(210, 300, 120, 18);
    range.selectNodeContents(screen.getByText("A linked paragraph."));
    act(() => {
      document.getSelection()?.removeAllRanges();
      document.getSelection()?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    const promotion = deferred<MaterialRecord>();
    if (failure === "article") vi.mocked(api.read.savePreview).mockRejectedValueOnce(new Error("Disk full"));
    if (failure === "annotation") vi.mocked(api.read.saveAnnotation).mockRejectedValueOnce(new Error("Write failed"));
    vi.mocked(api.read.savePreview).mockReturnValueOnce(promotion.promise);
    await press(action);
    if (failure === "article") {
      expect(screen.getByRole("alert").textContent).toContain("Disk full");
      expect(api.read.saveAnnotation).not.toHaveBeenCalled();
      await press("Retry");
    }
    expect(api.read.saveAnnotation).not.toHaveBeenCalled();
    expect(api.read.savePreview).toHaveBeenLastCalledWith(preview.previewId, linked.id);
    const imported = { ...linked, id: "cccccccccccccccc" };
    vi.mocked(api.read.getMaterial).mockResolvedValue(imported);
    await act(async () => { promotion.resolve(imported); await flush(); });
    if (failure === "annotation") {
      expect(screen.getByRole("alert").textContent).toContain("Write failed");
      await press("Retry");
      expect(vi.mocked(api.read.saveAnnotation).mock.calls[1]).toEqual(vi.mocked(api.read.saveAnnotation).mock.calls[0]);
    }
    expect(api.read.savePreview).toHaveBeenCalledTimes(failure === "article" ? 2 : 1);
    expect(api.read.saveAnnotation).toHaveBeenCalledTimes(failure === "annotation" ? 2 : 1);
    expect(api.read.saveAnnotation).toHaveBeenLastCalledWith(expect.objectContaining({
      materialId: imported.id, view: "web", kind: action === "Add a note" ? "comment" : "highlight", quote: "A linked paragraph.",
    }));
    const saved = vi.mocked(api.read.saveAnnotation).mock.calls.at(-1)![0];
    expect(parseLocator(saved.locator)).toMatchObject({
      schema: "content.locator.v1",
      context: { owner: { kind: "material", materialId: imported.id, view: "web" } },
      quote: { exact: "A linked paragraph." },
    });
    if (action === "Add a note") expect(screen.getByRole("textbox", { name: "Note" })).toBeTruthy();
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
    localStorage.setItem(positionKey(mid, article.reader), JSON.stringify({ version: 1, top: 1000, scrollHeight: 1500, progress: 1 }));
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
