// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { documentReadingPositionKey } from "@read/reader";
import { readerStateKey } from "@read/reader-pdf";
import { SplitGroup, type Selection } from "@read/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaterialSummary } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";
import type { Library } from "./useLibrary";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));
// The reader of the selected material is not what these tests look at.
vi.mock("./MaterialReader", () => ({ MaterialReader: ({ id }: { id: string }) => <div>Reader of {id}</div> }));

import { LibraryView, rowSource, type LibraryNotice } from "./LibraryView";

const summary = (id: string, title: string): MaterialSummary => ({ id, url: `https://example.test/${id}`, title, fetchedAt: "2026-09-18T00:00:00.000Z", readingMinutes: 3, origin: "web", mediaType: "text/html", quality: { completeness: "declared_full", conformance: "conformant", identityConfidence: "strong", safety: "safe", warnings: [] }, tags: [], kind: "webpage", readyViews: ["web"] });
const materials = [summary("aaaaaaaaaaaaaaaa", "Cache keys"), summary("bbbbbbbbbbbbbbbb", "Momentum")];
const library: Library = { materials, tags: [], sort: "newest", query: "", error: undefined, loading: false, setSort: () => undefined, setQuery: () => undefined, refresh: async () => undefined };
const shell = { listToolbar: null, trailing: null, agentPanel: undefined };

function renderLibrary(selected: Selection, notice: LibraryNotice | undefined) {
  render(
    <SplitGroup id="content" aria-label="Content">
      <LibraryView library={library} selected={selected} onSelectionChange={() => undefined} onOpenLink={() => undefined} onOpenMaterial={() => undefined} onOpenSettings={() => undefined} shell={shell} narrowed={false} notice={notice} />
    </SplitGroup>,
  );
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

describe("LibraryView notice", () => {
  it("identifies local documents by format without relabelling web articles or papers", () => {
    const web = summary("0123456789abcdef", "Notes");
    const file = { ...web, origin: "file" as const, url: "file:///Notes.md", mediaType: "text/markdown" };
    expect(rowSource(file)).toBe("Markdown · Local file");
    expect(rowSource({ ...file, mediaType: "text/plain" })).toBe("Plain text · Local file");
    expect(rowSource({ ...file, mediaType: "application/pdf", kind: "preprint" })).toBe("Preprint · Local file");
    expect(rowSource(web)).toBe("Web page · example.test");
  });

  it("refreshes progress on an existing row when playback or reading advances", () => {
    api.read = mockRead();
    const view = (fraction: number) => (
      <SplitGroup id="content" aria-label="Content">
        <LibraryView library={library} selected={new Set()} onSelectionChange={() => undefined}
          onOpenLink={() => undefined} onOpenMaterial={() => undefined} onOpenSettings={() => undefined} shell={shell} narrowed
          progress={new Map([["aaaaaaaaaaaaaaaa", { fraction, updatedAt: Date.now(), finished: false, kind: "document" }]])} />
      </SplitGroup>
    );
    const { rerender } = render(view(0.2));
    expect(screen.getByText(/20% read/)).toBeTruthy();
    rerender(view(0.6));
    expect(screen.getByText(/60% read/)).toBeTruthy();
  });
  it("says a material added again was in the library already while it is the one selected", () => {
    api.read = mockRead();
    renderLibrary(new Set(["aaaaaaaaaaaaaaaa"]), { materialId: "aaaaaaaaaaaaaaaa", text: "Already in your library" });
    expect(screen.getByRole("status").textContent).toBe("Already in your library");
    expect(screen.queryByText("1 selected")).toBeNull();
    // Its own line: next to Copy BibTeX and Delete a narrow list column cut it to "Already in …".
    expect(screen.getByRole("status").closest(".truncate")).toBeNull();
  });

  it("shows the selection count instead once another material is selected", () => {
    api.read = mockRead();
    renderLibrary(new Set(["bbbbbbbbbbbbbbbb"]), { materialId: "aaaaaaaaaaaaaaaa", text: "Already in your library" });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("1 selected")).toBeTruthy();
  });

  it("marks each library row with its provenance badge (Email vs Web)", () => {
    api.read = mockRead();
    const emailMat: MaterialSummary = {
      ...summary("cccccccccccccccc", "Why ESLint isn't being rewritten in Rust"),
      origin: "email",
      kind: "newsletter",
      publication: "JavaScript Weekly",
    };
    const mixedLib: Library = { ...library, materials: [emailMat, materials[0]!] };
    render(
      <SplitGroup id="content" aria-label="Content">
        <LibraryView library={mixedLib} selected={new Set()} onSelectionChange={() => undefined} onOpenLink={() => undefined} onOpenMaterial={() => undefined} onOpenSettings={() => undefined} shell={shell} narrowed={false} />
      </SplitGroup>,
    );
    const rows = screen.getAllByRole("row");
    expect(rows[0]?.textContent).toContain("Email");
    expect(rows[0]?.textContent).toContain("Newsletter · JavaScript Weekly");
    expect(rows[1]?.textContent).toContain("Web");
  });

  it("formats dates with shortDateTime and omits redundant pdf signal on PDF rows", () => {
    api.read = mockRead();
    const pdfMat: MaterialSummary = {
      ...summary("dddddddddddddddd", "GPUI Architecture"),
      mediaType: "application/pdf",
      kind: "preprint",
      fetchedAt: "2026-01-15T10:30:00.000Z",
    };
    const pdfLib: Library = { ...library, materials: [pdfMat] };
    render(
      <SplitGroup id="content" aria-label="Content">
        <LibraryView library={pdfLib} selected={new Set()} onSelectionChange={() => undefined} onOpenLink={() => undefined} onOpenMaterial={() => undefined} onOpenSettings={() => undefined} shell={shell} narrowed={false} />
      </SplitGroup>,
    );
    const row = screen.getByRole("row");
    expect(row.textContent).toContain("3 min");
    expect(row.textContent).not.toContain("2026-01-15");
    expect(within(row).queryByText("pdf")).toBeNull();
  });

  it("tags selected materials via the Tag button and # shortcut", async () => {
    const updateMaterialsTags = vi.fn(async () => 2);
    const refresh = vi.fn(async () => undefined);
    api.read = mockRead({ updateMaterialsTags });
    const taggedLib: Library = {
      ...library,
      tags: [{ tag: "rust", count: 1 }],
      refresh,
    };
    render(
      <SplitGroup id="content" aria-label="Content">
        <LibraryView library={taggedLib} selected={new Set(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"])} onSelectionChange={() => undefined} onOpenLink={() => undefined} onOpenMaterial={() => undefined} onOpenSettings={() => undefined} shell={shell} narrowed={false} />
      </SplitGroup>,
    );

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Tag selected materials (#)" })); await flush(); });
    const input = await screen.findByRole("textbox", { name: "Filter or create tag" });
    fireEvent.change(input, { target: { value: "gpui" } });
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); await flush(); });

    expect(updateMaterialsTags).toHaveBeenCalledWith(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"], { add: ["gpui"] });
    expect(refresh).toHaveBeenCalled();

    // Closing and re-opening via # shortcut
    await act(async () => { fireEvent.keyDown(document.body, { key: "Escape" }); await flush(); });
    await act(async () => { fireEvent.keyDown(window, { key: "#" }); await flush(); });
    expect(await screen.findByRole("textbox", { name: "Filter or create tag" })).toBeTruthy();
  });
});

describe("LibraryView delete", () => {
  /** The view with its selection held the way App holds it, so a delete can clear it. */
  function SelectingLibrary({ initial }: { initial: Selection }) {
    const [selected, setSelected] = useState<Selection>(initial);
    return (
      <SplitGroup id="content" aria-label="Content">
        <LibraryView library={library} selected={selected} onSelectionChange={setSelected} onOpenLink={() => undefined} onOpenMaterial={() => undefined} onOpenSettings={() => undefined} shell={shell} narrowed={false} />
      </SplitGroup>
    );
  }

  it("only clears the deleted material's view and positions after deletion succeeds", async () => {
    const id = "aaaaaaaaaaaaaaaa";
    const keys = (mid: string) => [documentReadingPositionKey(`${mid}:web:test-output-identity`), readerStateKey(`${mid}:pdf`), `read:view:${mid}`];
    for (const key of [...keys(id), ...keys(id + "b")]) localStorage.setItem(key, "saved");
    api.read = mockRead({ deleteMaterials: vi.fn(async () => ({})).mockRejectedValueOnce(new Error("Busy")) });
    render(<SelectingLibrary initial={new Set([id])} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Delete 1/ })); await flush(); });
    const sheet = screen.getByRole("dialog", { name: "Delete 1 material?" });
    const confirm = () => act(async () => { fireEvent.click(within(sheet).getByRole("button", { name: "Delete 1" })); await flush(); });
    await confirm();
    for (const key of keys(id)) expect(localStorage.getItem(key)).toBe("saved");
    await confirm();
    for (const key of keys(id)) expect(localStorage.getItem(key)).toBeNull();
    for (const key of keys(id + "b")) expect(localStorage.getItem(key)).toBe("saved");
  });

  it("closes the sheet on a delete that kept the pictures, and says why they were kept", async () => {
    const picturesKept = "The materials were deleted, but their cached pictures were kept: EACCES";
    api.read = mockRead({ deleteMaterials: vi.fn(async () => ({ picturesKept })) });
    render(<SelectingLibrary initial={new Set(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"])} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Delete 2/ })); await flush(); });
    const sheet = screen.getByRole("dialog", { name: "Delete 2 materials?" });
    await act(async () => { fireEvent.click(within(sheet).getByRole("button", { name: "Delete 2" })); await flush(); });
    expect(api.read.deleteMaterials).toHaveBeenCalledWith(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("2 selected")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe(picturesKept);
    // Selecting something again retires it: it does not come back once the selection is cleared.
    const row = screen.getAllByRole("row")[0]!;
    await act(async () => { fireEvent.click(row); await flush(); });
    expect(screen.getByText("1 selected")).toBeTruthy();
    await act(async () => { fireEvent.keyDown(row, { key: "Escape" }); await flush(); });
    expect(screen.queryByText("1 selected")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
