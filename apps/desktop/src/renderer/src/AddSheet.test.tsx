// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaterialRecord, OpenUrlResult, SourceRecord } from "../../shared/contracts";
import { deferred, flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { AddSheet } from "./AddSheet";
import { useAddMaterial } from "./useAddMaterial";

const source: SourceRecord = { id: "src-1", kind: "arxiv", locator: "cs.CL", title: "arXiv cs.CL", addedAt: "2026-09-18T00:00:00.000Z", intervalMinutes: 360, failureCount: 0, itemCount: 0, keptCount: 0, weeklyRate: 0 };

function setup() {
  const onSubmit = vi.fn();
  const onSubscribed = vi.fn();
  render(<AddSheet open busy={false} onClose={() => undefined} onSubmit={onSubmit} onSubscribed={onSubscribed} />);
  const input = screen.getByRole("textbox", { name: "Paste a URL or an arXiv category" });
  const form = input.closest("form")!;
  return { input, form, onSubmit, onSubscribed };
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("AddSheet", () => {
  it("shows an empty drop and a rejected import, then accepts the same file on retry", async () => {
    const onAdded = vi.fn(async () => undefined);
    const openFile = vi.fn<typeof api.read.openFile>()
      .mockResolvedValueOnce({ ok: false, code: "IMPORT_FAILED", message: "Could not read the file." })
      .mockResolvedValueOnce({ ok: true, material: { id: "doc" } as MaterialRecord, existing: true });
    api.read = mockRead({ openFile });
    function ImportSheet() {
      const add = useAddMaterial(onAdded);
      return <AddSheet open={add.open} busy={add.busy} error={add.error} onClose={add.close} onFile={add.file} onSubmit={add.url} onSubscribed={() => undefined} />;
    }
    render(<ImportSheet />);
    await act(async () => {
      fireEvent.drop(window, { dataTransfer: { files: [new File([], "empty.txt")] } });
      await flush();
    });
    expect(screen.getByText("This file is empty. Choose another file.")).toBeTruthy();
    expect(openFile).not.toHaveBeenCalled();
    const file = new File(["abc"], "notes.md", { type: "text/markdown" });
    Object.defineProperty(file, "arrayBuffer", { value: async () => new Uint8Array([97, 98, 99]).buffer });
    const chooseFile = async () => act(async () => {
      const input = screen.getByRole("dialog").querySelector<HTMLInputElement>('input[type="file"]')!;
      fireEvent.change(input, { target: { files: [file] } });
      await flush();
    });
    await chooseFile();
    expect(screen.getByText("Could not read the file.")).toBeTruthy();
    expect(onAdded).not.toHaveBeenCalled();
    await chooseFile();
    expect(openFile).toHaveBeenCalledTimes(2);
    expect(openFile).toHaveBeenLastCalledWith({ name: "notes.md", mediaType: "text/markdown", bytes: new Uint8Array([97, 98, 99]) });
    expect(onAdded).toHaveBeenCalledWith("doc", true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("ignores drops over other dialogs and blocks concurrent imports until an error is handled", async () => {
    const pending = deferred<OpenUrlResult>();
    const openFile = vi.fn(() => pending.promise);
    api.read = mockRead({ openFile });
    const onAdded = vi.fn(async () => undefined);
    const { result } = renderHook(() => useAddMaterial(onAdded));
    const file = new File(["A"], "notes.txt");
    Object.defineProperty(file, "arrayBuffer", { value: async () => new Uint8Array([65]).buffer });
    const drop = () => fireEvent.drop(window, { dataTransfer: { files: [file] } });
    const other = render(<div role="dialog">Settings</div>);
    await act(async () => { drop(); await flush(); });
    expect(openFile).not.toHaveBeenCalled();
    other.unmount();
    await act(async () => { drop(); drop(); await flush(); });
    expect(result.current.busy).toBe(true);
    expect(openFile).toHaveBeenCalledTimes(1);
    await act(async () => { pending.reject(new Error("Storage full.")); await flush(); });
    expect(result.current).toMatchObject({ busy: false, open: true, error: "Storage full." });
    expect(onAdded).not.toHaveBeenCalled();
  });

  it("recognises an arXiv category locally and subscribes on submit", async () => {
    api.read = mockRead({ addSource: vi.fn(async () => ({ ok: true as const, source, added: 12 })) });
    const { input, form, onSubscribed } = setup();
    fireEvent.change(input, { target: { value: "cs.CL" } });
    expect(screen.getByRole("status").textContent).toContain("arXiv category · cs.CL");
    expect(screen.getByRole("button", { name: "Subscribe to arXiv cs.CL" })).toBeTruthy();
    expect(api.read.detectSource).not.toHaveBeenCalled();
    await act(async () => { fireEvent.submit(form); await flush(); });
    expect(api.read.addSource).toHaveBeenCalledWith("cs.CL");
    expect(onSubscribed).toHaveBeenCalledWith({ source, added: 12 });
  });

  it("detects a page through the engine and hands it to the owner to read", async () => {
    api.read = mockRead({ detectSource: vi.fn(async () => ({ kind: "page" as const, url: "https://example.org/post" })) });
    const { input, form, onSubmit } = setup();
    fireEvent.change(input, { target: { value: "https://example.org/post" } });
    await act(async () => { fireEvent.submit(form); await flush(); });
    expect(api.read.detectSource).toHaveBeenCalledWith("https://example.org/post");
    expect(onSubmit).toHaveBeenCalledWith("https://example.org/post");
  });

  it("holds a page that declares a feed: reading it is the next step, subscribing to its feed the other", async () => {
    const page = { kind: "page" as const, url: "https://example.org/docs/guide", feed: "https://example.org/rss.xml" };
    api.read = mockRead({ detectSource: vi.fn(async () => page), addSource: vi.fn(async () => ({ ok: true as const, source, added: 3 })) });
    const { input, form, onSubmit, onSubscribed } = setup();
    fireEvent.change(input, { target: { value: page.url } });
    await act(async () => { fireEvent.submit(form); await flush(); });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("Page · example.org");
    expect(screen.getByRole("button", { name: "Read" })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Subscribe to example.org" })); await flush(); });
    expect(api.read.addSource).toHaveBeenCalledWith("https://example.org/rss.xml");
    expect(onSubscribed).toHaveBeenCalledWith({ source, added: 3 });
  });

  it("reads a page that declares a feed when the field is submitted again", async () => {
    api.read = mockRead({ detectSource: vi.fn(async () => ({ kind: "page" as const, url: "https://example.org/docs/guide", feed: "https://example.org/rss.xml" })) });
    const { input, form, onSubmit } = setup();
    fireEvent.change(input, { target: { value: "https://example.org/docs/guide" } });
    await act(async () => { fireEvent.submit(form); await flush(); });
    await act(async () => { fireEvent.submit(form); await flush(); });
    expect(onSubmit).toHaveBeenCalledWith("https://example.org/docs/guide");
    expect(api.read.addSource).not.toHaveBeenCalled();
  });

  it("detects a feed, offers to subscribe, and shows a refused subscription in the field", async () => {
    api.read = mockRead({
      detectSource: vi.fn(async () => ({ kind: "feed" as const, url: "https://example.org/feed.xml", title: "Example" })),
      addSource: vi.fn(async () => ({ ok: false as const, code: "SOURCE_EXISTS", message: "Already subscribed." })),
    });
    const { input, form, onSubscribed } = setup();
    fireEvent.change(input, { target: { value: "https://example.org/feed.xml" } });
    await act(async () => { fireEvent.submit(form); await flush(); });
    expect(screen.getByRole("button", { name: "Subscribe to Example" })).toBeTruthy();
    await act(async () => { fireEvent.submit(form); await flush(); });
    expect(api.read.addSource).toHaveBeenCalledWith("https://example.org/feed.xml");
    expect(onSubscribed).not.toHaveBeenCalled();
    expect(screen.getByText("Already subscribed.")).toBeTruthy();
  });

  it("shows a detection failure instead of swallowing it", async () => {
    api.read = mockRead({ detectSource: vi.fn(async () => { throw new Error("offline"); }) });
    const { input, form } = setup();
    fireEvent.change(input, { target: { value: "https://example.org" } });
    await act(async () => { fireEvent.submit(form); await flush(); });
    expect(screen.getByText("offline")).toBeTruthy();
  });

  it("offers Read episode alongside Subscribe when an episode carries its show feed", async () => {
    const episode = {
      kind: "episode" as const,
      url: "https://podcasts.apple.com/us/podcast/dwarkesh/id1516093381?i=10001",
      mediaKind: "audio" as const,
      title: "Dwarkesh Podcast",
      feed: "https://api.substack.com/feed/podcast/1084089.rss",
    };
    api.read = mockRead({
      detectSource: vi.fn(async () => episode),
      addSource: vi.fn(async () => ({ ok: true as const, source: { ...source, kind: "podcast" as const }, added: 5 })),
    });
    const { input, form, onSubmit, onSubscribed } = setup();
    fireEvent.change(input, { target: { value: episode.url } });
    await act(async () => { fireEvent.submit(form); await flush(); });
    expect(screen.getByRole("status").textContent).toContain("Podcast episode · Dwarkesh Podcast");
    expect(screen.getByRole("button", { name: "Read episode" })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Subscribe to api.substack.com" })); await flush(); });
    expect(api.read.addSource).toHaveBeenCalledWith("https://api.substack.com/feed/podcast/1084089.rss");
    expect(onSubscribed).toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("normalizes lowercase and hyphenated arXiv categories locally before subscribing", async () => {
    api.read = mockRead({ addSource: vi.fn(async () => ({ ok: true as const, source, added: 8 })) });
    const { input, form, onSubscribed } = setup();
    fireEvent.change(input, { target: { value: "cs.cl" } });
    expect(screen.getByRole("status").textContent).toContain("arXiv category · cs.CL");
    expect(screen.getByRole("button", { name: "Subscribe to arXiv cs.CL" })).toBeTruthy();
    expect(api.read.detectSource).not.toHaveBeenCalled();
    await act(async () => { fireEvent.submit(form); await flush(); });
    expect(api.read.addSource).toHaveBeenCalledWith("cs.CL");
    expect(onSubscribed).toHaveBeenCalledWith({ source, added: 8 });

    fireEvent.change(input, { target: { value: "cond-mat.mtrl-sci" } });
    expect(screen.getByRole("status").textContent).toContain("arXiv category · cond-mat.mtrl-sci");
  });
});
