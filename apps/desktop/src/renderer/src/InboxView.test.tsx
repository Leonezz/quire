// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { SplitGroup } from "@read/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemDecision, ItemRecord, MaterialRecord } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

vi.mock("./MaterialReader", () => ({
  MaterialReader: ({ id, onBack }: { id: string; onBack: () => void }) => (
    <div>
      <div>Reading {id}</div>
      <button type="button" onClick={onBack}>Back</button>
    </div>
  ),
}));

import { InboxView } from "./InboxView";

const item = (id: string, title: string): ItemRecord => ({ id, sourceId: "s", sourceTitle: "S", sourceKind: "feed", title, gist: "", link: `https://x/${id}`, publishedAt: "2026-09-18T00:00:00.000Z", fetchedAt: "2026-09-18T00:00:00.000Z", readingMinutes: 1, signals: {}, summaryOnly: false });
const shell = { listToolbar: null, trailing: null, agentPanel: undefined };

/** The Inbox as App drives it: the selection lives above the view, and refresh drops decided items. */
function Inbox({ initial, decided }: { initial: ItemRecord[]; decided: Set<string> }) {
  const [items, setItems] = useState(initial);
  const [selectedId, setSelectedId] = useState<string | undefined>(initial[0]?.id);
  const refresh = async () => { setItems(initial.filter((entry) => !decided.has(entry.id))); };
  return (
    <SplitGroup id="content" aria-label="Content">
      <InboxView items={items} selectedId={selectedId} onSelect={setSelectedId} refresh={refresh} onOpenLink={() => undefined} onOpenMaterial={() => undefined} shell={shell} empty="Nothing new." />
    </SplitGroup>
  );
}

const selectedRow = () => screen.getAllByRole("row").find((row) => row.getAttribute("aria-selected") === "true");

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("InboxView", () => {
  it("keeps a video enclosure's RSS origin unless the source or entry declares YouTube", () => {
    api.read = mockRead();
    render(<Inbox decided={new Set()} initial={[
      { ...item("a", "Enclosure"), signals: { media: "video", enclosureType: "video/mp4", enclosureUrl: "https://example.org/show.mp4" } },
      { ...item("b", "Channel"), sourceKind: "youtube", signals: { media: "video" } },
      { ...item("c", "Atom"), signals: { media: "video", videoId: "abcdefghijk" } },
    ]} />);
    const rows = screen.getAllByRole("row");
    expect(rows.find((row) => row.textContent?.includes("Enclosure"))?.textContent).toContain("RSS");
    expect(rows.filter((row) => row.textContent?.includes("YouTube"))).toHaveLength(2);
  });

  it("leaves editing, composition, repeated keys and overlay shortcuts alone", async () => {
    api.read = mockRead();
    render(<>
      <Inbox decided={new Set()} initial={[item("a", "Alpha"), item("b", "Bravo")]} />
      <input aria-label="Query" />
      <div contentEditable suppressContentEditableWarning><span>Editing</span></div>
    </>);
    const press = (target: HTMLElement) => {
      for (const key of ["ArrowDown", "q", "e", "k", "Enter"]) fireEvent.keyDown(target, { key });
    };
    press(screen.getByRole("textbox", { name: "Query" }));
    press(screen.getByText("Editing"));
    fireEvent.keyDown(document.body, { key: "q", isComposing: true });
    fireEvent.keyDown(document.body, { key: "e", repeat: true });
    for (const role of ["dialog", "alertdialog", "menu"]) {
      const overlay = render(<div role={role}>Overlay</div>);
      press(screen.getByText("Overlay"));
      press(document.body);
      overlay.unmount();
    }
    await act(flush);
    expect(selectedRow()?.textContent).toContain("Alpha");
    expect(api.read.decideItem).not.toHaveBeenCalled();
    expect(api.read.keepItem).not.toHaveBeenCalled();
    expect(api.read.readItem).not.toHaveBeenCalled();
  });

  it("restores the last dismissed row and keeps Undo available if restoring fails", async () => {
    const decided = new Set<string>();
    const article = item("a", "Alpha");
    let failOnce = true;
    const decideItem = vi.fn(async (id: string, decision: ItemDecision) => {
      if (decision === "dismiss") decided.add(id);
      if (decision === "undismiss") {
        if (failOnce) { failOnce = false; throw new Error("Could not restore Alpha."); }
        decided.delete(id);
      }
      return article;
    });
    api.read = mockRead({ decideItem });
    render(<Inbox decided={decided} initial={[article]} />);
    await act(async () => { fireEvent.keyDown(document.body, { key: "e" }); await flush(); });
    expect(decideItem).toHaveBeenLastCalledWith("a", "dismiss");
    expect(screen.queryByRole("row")).toBeNull();
    expect(screen.getByText("Dismissed · Alpha")).toBeTruthy();
    const undo = async () => act(async () => { fireEvent.click(screen.getByRole("button", { name: "Undo" })); await flush(); });
    await undo();
    expect(screen.getByText("Could not restore Alpha.")).toBeTruthy();
    await undo();
    expect(decideItem).toHaveBeenLastCalledWith("a", "undismiss");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.getAllByRole("row").some((row) => row.textContent?.includes("Alpha"))).toBe(true);
  });

  it("keeps the last source article selected while it is open and after refresh", async () => {
    const article = item("a", "React Status");
    const onSelect = vi.fn();
    const refresh = vi.fn(async () => undefined);
    api.read = mockRead({ readItem: async () => ({ ok: true, material: { id: "issue" } as MaterialRecord }) });
    const view = (entry: ItemRecord) => (
      <SplitGroup id="content" aria-label="Content">
        <InboxView sourceView items={[entry]} selectedId={entry.id} onSelect={onSelect} refresh={refresh} onOpenLink={() => undefined} onOpenMaterial={() => undefined} shell={shell} empty="Empty" />
      </SplitGroup>
    );
    const { rerender } = render(view(article));
    await act(async () => { fireEvent.keyDown(document.body, { key: "Enter" }); await flush(); });
    expect(refresh).toHaveBeenCalled();
    rerender(view({ ...article, openedAt: "now" }));
    expect(onSelect).not.toHaveBeenCalled();
    expect(selectedRow()?.textContent).toContain("React Status");
    expect(screen.getByText("Reading issue")).toBeTruthy();
  });

  it("queues the selected row on q even when another row starts with Q, twice in a row", async () => {
    const decided = new Set<string>();
    const decideItem = vi.fn(async (id: string) => { decided.add(id); return { ...item(id, id), queuedAt: "now" }; });
    api.read = mockRead({ decideItem });
    render(<Inbox decided={decided} initial={[item("a", "Alpha"), item("b", "Bravo"), item("c", "Quoting The New York Times"), item("d", "Error Rate is Not Enough")]} />);

    // The decision letters are not typeahead: q on a focused row queues it instead of jumping to "Quoting…".
    const first = selectedRow();
    expect(first?.textContent).toContain("Alpha");
    act(() => { first?.focus(); });
    await act(async () => { fireEvent.keyDown(first!, { key: "q" }); await flush(); });
    expect(decideItem).toHaveBeenCalledTimes(1);
    expect(decideItem).toHaveBeenLastCalledWith("a", "queue");

    // The selection moved on to the next row; with focus back on the list, q queues that one too.
    const second = selectedRow();
    expect(second?.textContent).toContain("Bravo");
    act(() => { second?.focus(); });
    await act(async () => { fireEvent.keyDown(second!, { key: "q" }); await flush(); });
    expect(decideItem).toHaveBeenCalledTimes(2);
    expect(decideItem).toHaveBeenLastCalledWith("b", "queue");
    expect(selectedRow()?.textContent).toContain("Quoting The New York Times");
  });

  it("clears the Inbox highlight while reading an item that left the list, lets the reader click the neighbour, and lands on the neighbour on close", async () => {
    const decided = new Set<string>();
    const alpha = item("a", "Alpha");
    const bravo = item("b", "Bravo");
    const charlie = item("c", "Charlie");
    api.read = mockRead({
      readItem: async (id: string) => {
        decided.add(id);
        return { ok: true, material: { id: `mat-${id}` } as MaterialRecord };
      },
    });
    render(<Inbox decided={decided} initial={[alpha, bravo, charlie]} />);
    expect(selectedRow()?.textContent).toContain("Alpha");

    // Opening Alpha removes it from the Inbox: while reading mat-a, no row in the left list should be highlighted.
    await act(async () => { fireEvent.keyDown(document.body, { key: "Enter" }); await flush(); });
    expect(screen.getByText("Reading mat-a")).toBeTruthy();
    expect(selectedRow()).toBeUndefined();

    // Closing the reader lands selection on the next unread item (Bravo).
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Back" })); await flush(); });
    expect(selectedRow()?.textContent).toContain("Bravo");

    // Opening Bravo leaves only Charlie in the list with no highlight.
    // Because nothing is selected in the GridList, clicking Charlie opens it directly (React Aria onAction) instead of being blocked by a stale neighbour selection.
    await act(async () => { fireEvent.keyDown(document.body, { key: "Enter" }); await flush(); });
    expect(screen.getByText("Reading mat-b")).toBeTruthy();
    expect(selectedRow()).toBeUndefined();

    const charlieRow = screen.getAllByRole("row").find((row) => row.textContent?.includes("Charlie"));
    expect(charlieRow).toBeTruthy();
    await act(async () => { fireEvent.click(charlieRow!); await flush(); });
    expect(screen.getByText("Reading mat-c")).toBeTruthy();
    expect(screen.queryByRole("row")).toBeNull();
  });

  it("marks email newsletter items with an Email badge in the list and email · newsletter in the preview", () => {
    api.read = mockRead();
    const mailItem: ItemRecord = {
      ...item("m1", "Why ESLint isn't being rewritten in Rust"),
      sourceKind: "email",
      sourceTitle: "JavaScript Weekly",
    };
    const rssItem: ItemRecord = {
      ...item("r1", "This Week in Rust 680"),
      sourceKind: "feed",
      sourceTitle: "This Week in Rust",
    };
    render(<Inbox decided={new Set()} initial={[mailItem, rssItem]} />);
    const rows = screen.getAllByRole("row").filter((r) => r.hasAttribute("data-key"));
    expect(rows[0]?.textContent).toContain("Email");
    expect(rows[0]?.textContent).toContain("JavaScript Weekly");
    expect(rows[1]?.textContent).toContain("RSS");
    expect(screen.getByText("email · newsletter")).toBeTruthy();
  });

  it("opens already-opened source items directly into the reader and supports switching away and back", async () => {
    const readItem = vi.fn();
    api.read = mockRead({ readItem });
    const opened: ItemRecord = { ...item("a", "Opened Paper"), openedAt: "2026-09-19T00:00:00.000Z", materialId: "mat-opened" };
    const unread: ItemRecord = item("b", "Unread Paper");

    function SourceHarness() {
      const [selectedId, setSelectedId] = useState<string | undefined>(opened.id);
      return (
        <SplitGroup id="content" aria-label="Content">
          <InboxView sourceView items={[opened, unread]} selectedId={selectedId} onSelect={setSelectedId} refresh={async () => undefined} onOpenLink={() => undefined} onOpenMaterial={() => undefined} shell={shell} empty="Empty" />
        </SplitGroup>
      );
    }

    render(<SourceHarness />);
    expect(screen.getByText("Reading mat-opened")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Read now/ })).toBeNull();
    expect(readItem).not.toHaveBeenCalled();

    const unreadRow = screen.getAllByRole("row").find((row) => row.textContent?.includes("Unread Paper"))!;
    await act(async () => {
      fireEvent.pointerDown(unreadRow, { pointerType: "mouse", button: 0 });
      fireEvent.mouseDown(unreadRow, { button: 0, detail: 1 });
      fireEvent.pointerUp(unreadRow, { pointerType: "mouse", button: 0 });
      fireEvent.mouseUp(unreadRow, { button: 0, detail: 1 });
      fireEvent.click(unreadRow, { button: 0, detail: 1 });
      await flush();
    });
    expect(screen.getByRole("button", { name: /Read now/ })).toBeTruthy();
    expect(screen.queryByText("Reading mat-opened")).toBeNull();

    const openedRow = screen.getAllByRole("row").find((row) => row.textContent?.includes("Opened Paper"))!;
    await act(async () => {
      fireEvent.pointerDown(openedRow, { pointerType: "mouse", button: 0 });
      fireEvent.mouseDown(openedRow, { button: 0, detail: 1 });
      fireEvent.pointerUp(openedRow, { pointerType: "mouse", button: 0 });
      fireEvent.mouseUp(openedRow, { button: 0, detail: 1 });
      fireEvent.click(openedRow, { button: 0, detail: 1 });
      await flush();
    });
    expect(screen.getByText("Reading mat-opened")).toBeTruthy();
    expect(readItem).not.toHaveBeenCalled();
  });

  it("lets Back show the Continue preview for an auto-opened source item, reopens without refetching, and resets on row switch", async () => {
    const readItem = vi.fn();
    api.read = mockRead({ readItem });
    const opened: ItemRecord = { ...item("a", "Opened Paper"), openedAt: "2026-09-19T00:00:00.000Z", materialId: "mat-opened" };
    const unread: ItemRecord = item("b", "Unread Paper");

    function SourceHarness() {
      const [selectedId, setSelectedId] = useState<string | undefined>(opened.id);
      return (
        <SplitGroup id="content" aria-label="Content">
          <InboxView sourceView items={[opened, unread]} selectedId={selectedId} onSelect={setSelectedId} refresh={async () => undefined} onOpenLink={() => undefined} onOpenMaterial={() => undefined} shell={shell} empty="Empty" />
        </SplitGroup>
      );
    }

    render(<SourceHarness />);
    expect(screen.getByText("Reading mat-opened")).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Back" })); await flush(); });
    const continueBtn = screen.getByRole("button", { name: /Continue/ });
    expect(continueBtn).toBeTruthy();

    await act(async () => { fireEvent.click(continueBtn); await flush(); });
    expect(screen.getByText("Reading mat-opened")).toBeTruthy();
    expect(readItem).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Back" })); await flush(); });
    expect(screen.getByRole("button", { name: /Continue/ })).toBeTruthy();

    const unreadRow = screen.getAllByRole("row").find((row) => row.textContent?.includes("Unread Paper"))!;
    await act(async () => {
      fireEvent.pointerDown(unreadRow, { pointerType: "mouse", button: 0 });
      fireEvent.mouseDown(unreadRow, { button: 0, detail: 1 });
      fireEvent.pointerUp(unreadRow, { pointerType: "mouse", button: 0 });
      fireEvent.mouseUp(unreadRow, { button: 0, detail: 1 });
      fireEvent.click(unreadRow, { button: 0, detail: 1 });
      await flush();
    });
    const openedRow = screen.getAllByRole("row").find((row) => row.textContent?.includes("Opened Paper"))!;
    await act(async () => {
      fireEvent.pointerDown(openedRow, { pointerType: "mouse", button: 0 });
      fireEvent.mouseDown(openedRow, { button: 0, detail: 1 });
      fireEvent.pointerUp(openedRow, { pointerType: "mouse", button: 0 });
      fireEvent.mouseUp(openedRow, { button: 0, detail: 1 });
      fireEvent.click(openedRow, { button: 0, detail: 1 });
      await flush();
    });
    expect(screen.getByText("Reading mat-opened")).toBeTruthy();
    expect(readItem).not.toHaveBeenCalled();
  });

  it("keeps source items with materialId but no openedAt on the Read now preview", () => {
    api.read = mockRead();
    const seededUnread: ItemRecord = { ...item("a", "Seeded Paper"), materialId: "mat-seeded" };
    render(
      <SplitGroup id="content" aria-label="Content">
        <InboxView sourceView items={[seededUnread]} selectedId={seededUnread.id} onSelect={vi.fn()} refresh={async () => undefined} onOpenLink={() => undefined} onOpenMaterial={() => undefined} shell={shell} empty="Empty" />
      </SplitGroup>,
    );
    expect(screen.getByRole("button", { name: /Read now/ })).toBeTruthy();
    expect(screen.queryByText("Reading mat-seeded")).toBeNull();
  });
});
