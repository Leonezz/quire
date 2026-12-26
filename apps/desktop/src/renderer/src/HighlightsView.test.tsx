// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { SplitGroup } from "@read/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Annotation, AnnotationPage, MaterialSummary } from "../../shared/contracts";
import { read } from "./api";
import { annotationKey, retryNoteSave, useAnnotations, useNoteEdits } from "./annotations";
import { HighlightsView } from "./HighlightsView";
import { rememberedView } from "./materialViews";
import { deferred, flush } from "./testApi";
import { LayoutContext } from "./useLayoutMode";

const sources = [
  { id: "aaaaaaaaaaaaaaaa", title: "Cache keys" },
  { id: "bbbbbbbbbbbbbbbb", title: "Letters from Ada" },
] as MaterialSummary[];
const first: Annotation = {
  id: "1111111111111111", materialId: sources[0]!.id, kind: "highlight", color: "#ffd400", view: "pdf",
  quote: "An unexpected result", note: "See appendix", locator: "pdf-region:v1:1",
  createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-04T00:00:00.000Z",
};
// Annotation IDs belong to each material, so the two rows deliberately share one.
const second: Annotation = {
  ...first, materialId: sources[1]!.id, view: "web", quote: "A day in May", note: "Compare letters",
  updatedAt: "2026-09-02T00:00:00.000Z",
};
const page = (...annotations: Annotation[]): AnnotationPage => ({ annotations, total: annotations.length, hasMore: false, skippedFiles: 0 });

function show(compact = false) {
  const onOpenMaterial = vi.fn();
  const onCountChange = vi.fn();
  const showContent = vi.fn();
  render(
    <LayoutContext.Provider value={{ mode: compact ? "compact" : "wide", compactPane: "list", contentInset: false, listTitle: "Highlights", showContent, showList: vi.fn(), toggleSidebar: vi.fn() }}>
      <SplitGroup id="content" aria-label="Content">
        <HighlightsView materials={sources} onOpenMaterial={onOpenMaterial} onCountChange={onCountChange} shell={{ listToolbar: null, trailing: null, agentPanel: undefined }} />
      </SplitGroup>
    </LayoutContext.Provider>,
  );
  return { onOpenMaterial, onCountChange, showContent };
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

describe("HighlightsView", () => {
  it("waits for an edit from a reader that just closed before querying highlights", async () => {
    const save = deferred<Annotation>();
    const revised = { ...first, note: "New note" };
    vi.spyOn(read, "listAnnotations").mockResolvedValue([first]);
    vi.spyOn(read, "saveAnnotation").mockReturnValueOnce(save.promise);
    const query = vi.spyOn(read, "queryAnnotations").mockResolvedValue(page(revised));
    const reader = renderHook(() => useAnnotations(first.materialId));
    await act(flush);
    act(() => reader.result.current.updateNote(first.id, revised.note));
    reader.unmount();
    show();
    await act(flush);
    expect(query).not.toHaveBeenCalled();
    await act(async () => { save.resolve(revised); await flush(); });
    expect(query).toHaveBeenCalledTimes(1);
    expect(within(screen.getByRole("article")).getByText(revised.note)).toBeTruthy();
  });

  it("keeps the draft through another failure and retries directly into the active search", async ({ onTestFinished }) => {
    localStorage.setItem(`read:preview-annotations:${first.materialId}`, JSON.stringify([first]));
    const retry = deferred<Annotation>();
    const save = vi.spyOn(read, "saveAnnotation").mockRejectedValueOnce(new Error("disk full")).mockReturnValueOnce(retry.promise);
    const reader = renderHook(() => useAnnotations(first.materialId));
    await act(flush);
    const draft = "Check the original proof";
    act(() => reader.result.current.updateNote(first.id, draft));
    reader.unmount();
    // Drive both the initial query and the debounced searches explicitly.
    // The save queue and preview store still settle through their real promises.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const runQuery = () => act(async () => { await vi.runOnlyPendingTimersAsync(); });
    const { onOpenMaterial } = show();
    await runQuery();
    const article = screen.getByRole("article");
    expect(within(article).getByText(draft)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Cache keys");
    const search = screen.getByLabelText("Search highlights");
    fireEvent.change(search, { target: { value: "proof" } });
    await runQuery();
    expect(screen.getByText("No matching highlights.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Retry save" }));
    const busy = screen.getByRole("button", { name: "Saving…" });
    expect(busy.hasAttribute("disabled")).toBe(true);
    await act(async () => { fireEvent.click(busy); });
    expect(save).toHaveBeenCalledTimes(2);
    await act(async () => { retry.reject(new Error("still full")); });
    expect(screen.getByRole("alert").textContent).toContain(draft);

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry save" })); });
    await runQuery();
    expect(screen.getByRole("row").textContent).toContain(draft);
    expect(screen.getByDisplayValue("proof")).toBe(search);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(save).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenLastCalledWith({ ...first, note: draft });
    expect(onOpenMaterial).not.toHaveBeenCalled();
  });

  it("rejects duplicate or stale retries while a newer edit waits for the first retry", async () => {
    const retry = deferred<Annotation>();
    vi.spyOn(read, "listAnnotations").mockResolvedValue([first]);
    const save = vi.spyOn(read, "saveAnnotation").mockRejectedValueOnce(new Error("disk full")).mockReturnValueOnce(retry.promise);
    const reader = renderHook(() => ({ notes: useAnnotations(first.materialId), edits: useNoteEdits() }));
    await act(flush);
    await act(async () => { reader.result.current.notes.updateNote(first.id, "Draft"); await flush(); });
    const draft = reader.result.current.edits.get(annotationKey(first))!.annotation;
    await act(async () => {
      void retryNoteSave(draft);
      expect(retryNoteSave(draft)).toBeUndefined();
      reader.result.current.notes.updateNote(first.id, "Newer");
      expect(retryNoteSave(draft)).toBeUndefined();
      await flush();
    });
    expect(save).toHaveBeenCalledTimes(2);
    await act(async () => { retry.reject(new Error("still full")); await flush(); });
    expect(save).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenLastCalledWith({ ...first, note: "Newer" });
    expect(reader.result.current.notes.annotations[0]?.note).toBe("Newer");
    expect(reader.result.current.edits.size).toBe(0);
    expect(retryNoteSave(draft)).toBeUndefined();
  });

  it("will not recreate a highlight whose reader started deleting it before navigation", async () => {
    const deletion = deferred<void>();
    vi.spyOn(read, "listAnnotations").mockResolvedValue([first]);
    const save = vi.spyOn(read, "saveAnnotation").mockRejectedValueOnce(new Error("disk full"));
    vi.spyOn(read, "deleteAnnotation").mockReturnValueOnce(deletion.promise);
    const reader = renderHook(() => ({ notes: useAnnotations(first.materialId), edits: useNoteEdits() }));
    await act(flush);
    await act(async () => { reader.result.current.notes.updateNote(first.id, "Draft"); await flush(); });
    const draft = reader.result.current.edits.get(annotationKey(first))!.annotation;
    const removing = reader.result.current.notes.remove(first.id);
    reader.unmount();
    expect(retryNoteSave(draft)).toBeUndefined();
    deletion.resolve();
    await removing;
    expect(retryNoteSave(draft)).toBeUndefined();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("reads one page across materials and opens the original quote in the saved view", async () => {
    const query = vi.spyOn(read, "queryAnnotations").mockResolvedValue(page(first, second));
    const list = vi.spyOn(read, "listAnnotations");
    const { onOpenMaterial, onCountChange, showContent } = show(true);
    const rows = await screen.findAllByRole("row");
    expect(rows).toHaveLength(2);
    expect(query).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
    expect(onCountChange).toHaveBeenCalledWith(2);
    expect(within(screen.getByRole("article")).getByText("See appendix")).toBeTruthy();
    fireEvent.click(rows[1]!);
    expect(showContent).toHaveBeenCalled();
    expect(within(screen.getByRole("article")).getByText("Compare letters")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open in reader" }));
    expect(onOpenMaterial).toHaveBeenCalledWith(second.materialId, second.quote);
    expect(rememberedView(second.materialId)).toBe("web");
  });

  it("searches the preview's quotes, notes and source titles even with a broken file", async () => {
    for (const a of [second, first]) localStorage.setItem(`read:preview-annotations:${a.materialId}`, JSON.stringify([a]));
    localStorage.setItem("read:preview-annotations:cccccccccccccccc", "{broken");
    const { onCountChange } = show();
    expect(await screen.findByText(/Couldn’t read highlights from 1 material/)).toBeTruthy();
    expect(screen.getAllByRole("row")[0]!.textContent).toContain(first.quote);
    const search = screen.getByLabelText("Search highlights");
    for (const [term, quote] of [["may", second.quote], ["APPENDIX", first.quote], ["Ada", second.quote]]) {
      fireEvent.change(search, { target: { value: term } });
      await waitFor(() => expect(screen.getByRole("row").textContent).toContain(quote));
    }
    fireEvent.change(search, { target: { value: "missing" } });
    expect(await screen.findByText("No matching highlights.")).toBeTruthy();
    expect(onCountChange).toHaveBeenCalledTimes(1);
  });

  it("keeps the latest search result when a slow older request resolves", async () => {
    const slow = deferred<AnnotationPage>();
    const query = vi.spyOn(read, "queryAnnotations").mockReturnValueOnce(slow.promise).mockResolvedValue(page(second));
    show();
    await waitFor(() => expect(query).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText("Search highlights"), { target: { value: "May" } });
    await screen.findByRole("row");
    await act(async () => slow.resolve(page(first)));
    expect(screen.getByRole("row").textContent).toContain(second.quote);
  });

  it("retries a failed query and pages through older highlights by cursor", async () => {
    const query = vi.spyOn(read, "queryAnnotations").mockRejectedValueOnce(new Error("file error"))
      .mockResolvedValueOnce({ ...page(first), total: 2, hasMore: true })
      .mockResolvedValueOnce({ ...page(second), total: 2 });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    fireEvent.click(await screen.findByRole("button", { name: "Older" }));
    await waitFor(() => expect(screen.getByRole("row").textContent).toContain(second.quote));
    expect(query).toHaveBeenLastCalledWith({ before: [first.updatedAt, first.materialId, first.id] });
  });
});
