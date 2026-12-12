// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { SplitGroup } from "@read/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemRecord, MaterialRecord } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

vi.mock("./MaterialReader", () => ({ MaterialReader: ({ id }: { id: string }) => <div>Reading {id}</div> }));

import { InboxView } from "./InboxView";

const item = (id: string, title: string): ItemRecord => ({ id, sourceId: "s", sourceTitle: "S", sourceKind: "feed", title, gist: "", link: `https://x/${id}`, publishedAt: "2026-09-18T00:00:00.000Z", fetchedAt: "2026-09-18T00:00:00.000Z", readingMinutes: 1, signals: {}, summaryOnly: false });
const shell = { listToolbar: null, trailing: null, agentPanel: undefined };

/** The Inbox as App drives it: the selection lives above the view, and refresh drops decided items. */
function Inbox({ initial, decided }: { initial: ItemRecord[]; decided: Set<string> }) {
  const [items, setItems] = useState(initial);
  const [selectedId, setSelectedId] = useState<string | undefined>(initial[0]?.id);
  const refresh = async () => { setItems((current) => current.filter((entry) => !decided.has(entry.id))); };
  return (
    <SplitGroup id="content" aria-label="Content">
      <InboxView items={items} selectedId={selectedId} onSelect={setSelectedId} refresh={refresh} onOpenLink={() => undefined} onOpenMaterial={() => undefined} shell={shell} empty="Nothing new." />
    </SplitGroup>
  );
}

const selectedRow = () => screen.getAllByRole("row").find((row) => row.getAttribute("aria-selected") === "true");

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("InboxView", () => {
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
});
