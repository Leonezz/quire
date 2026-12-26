// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaterialView } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { ReaderToolbar, type ReaderToolbarProps } from "./ReaderToolbar";
import { DEFAULT_PREFS } from "./readingPrefs";

const web: MaterialView = { id: "web", label: "Web", url: "https://example.org/a", mediaType: "text/html", status: "ready" };
const pdf: MaterialView = { id: "pdf", label: "PDF", url: "https://example.org/a.pdf", mediaType: "application/pdf", status: "available" };
const failed: MaterialView = { id: "markdown", label: "Markdown", url: "https://example.org/a.md", mediaType: "text/markdown", status: "failed", error: "HTTP 503" };

function renderToolbar(views: ReaderToolbarProps["views"], extra: Partial<Pick<ReaderToolbarProps, "badge" | "onReport" | "onRebuild" | "onReextract" | "onRevertRebuild" | "tags">> = {}) {
  api.read = mockRead();
  render(<ReaderToolbar title="A page" subtitle="example.org · 0% · 3 min" badge={{ text: "web extract", low: false }} onReport={() => undefined} tocPinned={false} onTocChange={() => undefined} panel={null} onPanelChange={() => undefined} prefs={DEFAULT_PREFS} onPrefsChange={() => undefined} views={views} {...extra} />);
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("ReaderToolbar view switch", () => {
  it("keeps projection controls out of the PDF toolbar", async () => {
    renderToolbar({ view: "pdf", views: [web, pdf], fetching: undefined, onSelect: () => undefined });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Reading settings" })); await flush(); });
    expect(screen.getByLabelText("Line height")).toBeTruthy();
    expect(screen.queryByLabelText("Article content")).toBeNull();
  });

  it("shows one segment per view, the active one selected, only when there are at least two", () => {
    renderToolbar({ view: "web", views: [web, pdf, failed], fetching: undefined, onSelect: () => undefined });
    const group = screen.getByRole("radiogroup", { name: "View (v)" });
    const segments = screen.getAllByRole("radio");
    expect(group).toBeTruthy();
    expect(segments.map((segment) => segment.getAttribute("aria-label"))).toEqual(["Web", "PDF (fetch on demand)", "Markdown (fetch failed: HTTP 503)"]);
    expect(segments[0]!.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTitle("HTTP 503")).toBeTruthy();
    cleanup();
    renderToolbar({ view: "web", views: [web], fetching: undefined, onSelect: () => undefined });
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });

  it("says which view is being fetched", () => {
    renderToolbar({ view: "web", views: [web, pdf], fetching: "pdf", onSelect: () => undefined });
    expect(screen.getByRole("status").textContent).toBe("Fetching PDF…");
  });

  it("selects a segment on click and cycles with v, but not while typing", () => {
    const onSelect = vi.fn();
    renderToolbar({ view: "web", views: [web, pdf], fetching: undefined, onSelect });
    fireEvent.click(screen.getByRole("radio", { name: "PDF (fetch on demand)" }));
    expect(onSelect).toHaveBeenLastCalledWith("pdf");
    fireEvent.keyDown(document, { key: "v" });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith("pdf");
    const input = document.createElement("input");
    document.body.append(input);
    fireEvent.keyDown(input, { key: "v" });
    fireEvent.keyDown(document, { key: "v", metaKey: true });
    fireEvent.keyDown(document, { key: "v", isComposing: true });
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);
    fireEvent.keyDown(document, { key: "v" });
    dialog.remove();
    expect(onSelect).toHaveBeenCalledTimes(2);
    input.remove();
  });

  it("wraps the cycle around to the first view", () => {
    const onSelect = vi.fn();
    renderToolbar({ view: "pdf", views: [web, pdf], fetching: undefined, onSelect });
    fireEvent.keyDown(document, { key: "v" });
    expect(onSelect).toHaveBeenCalledWith("web");
  });
});

describe("ReaderToolbar quality pill", () => {
  const single = { view: "web" as const, views: [web], fetching: undefined, onSelect: () => undefined };

  it("is a button that opens a menu with the report action, and fires it", async () => {
    const onReport = vi.fn();
    renderToolbar(single, { badge: { text: "web extract · partial", low: true }, onReport });
    const pill = screen.getByRole("button", { name: "Quality: web extract · partial" });
    expect(pill.textContent).toContain("web extract · partial");
    await act(async () => { fireEvent.click(pill); await flush(); });
    const menu = await screen.findByRole("menu");
    const items = screen.getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(["Report rendering problem…"]);
    expect(menu.getAttribute("aria-labelledby")).toBe(pill.id);
    await act(async () => { fireEvent.click(items[0]!); await flush(); });
    expect(onReport).toHaveBeenCalledTimes(1);
  });

  it("offers the rebuild only when the reader can rebuild, and fires it", async () => {
    const onRebuild = vi.fn();
    renderToolbar(single, { onRebuild });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Quality: web extract" })); await flush(); });
    const rebuild = await screen.findByRole("menuitem", { name: "Rebuild with the agent" });
    await act(async () => { fireEvent.click(rebuild); await flush(); });
    expect(onRebuild).toHaveBeenCalledTimes(1);
  });

  it("offers Reset to default extraction on agent/site-rule badges and fires it", async () => {
    const onRevertRebuild = vi.fn();
    renderToolbar(single, { badge: { text: "extracted by agent", low: false }, onRevertRebuild });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Quality: extracted by agent" })); await flush(); });
    const reset = await screen.findByRole("menuitem", { name: "Reset to default extraction" });
    await act(async () => { fireEvent.click(reset); await flush(); });
    expect(onRevertRebuild).toHaveBeenCalledTimes(1);
  });

  it("offers Re-extract on built-in platform extract badges when onRevertRebuild is absent", async () => {
    const onReextract = vi.fn();
    renderToolbar(single, { badge: { text: "platform extract", low: false }, onReextract });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Quality: platform extract" })); await flush(); });
    const reextract = await screen.findByRole("menuitem", { name: "Re-extract" });
    await act(async () => { fireEvent.click(reextract); await flush(); });
    expect(onReextract).toHaveBeenCalledTimes(1);
  });
});

describe("ReaderToolbar tags", () => {
  const single = { view: "web" as const, views: [web], fetching: undefined, onSelect: () => undefined };

  it("shows tag count and opens TagPicker popover", async () => {
    const onOpenChange = vi.fn();
    const onToggle = vi.fn(async () => true);
    api.read = mockRead({ listTags: vi.fn(async () => [{ tag: "rust", count: 3 }, { tag: "ui", count: 1 }]) });
    const props = (open: boolean) => ({
      title: "A page",
      subtitle: "example.org · 0% · 3 min",
      badge: { text: "web extract", low: false },
      onReport: () => undefined,
      tocPinned: false,
      onTocChange: () => undefined,
      panel: null,
      onPanelChange: () => undefined,
      prefs: DEFAULT_PREFS,
      onPrefsChange: () => undefined,
      views: single,
      tags: { value: ["rust"], open, onOpenChange, onToggle },
    });
    const { rerender } = render(<ReaderToolbar {...props(false)} />);

    const button = screen.getByRole("button", { name: "Tags (#) — 1" });
    expect(button.textContent).toContain("1");
    fireEvent.click(button);
    expect(onOpenChange).toHaveBeenCalledWith(true);

    rerender(<ReaderToolbar {...props(true)} />);
    expect(await screen.findByRole("checkbox", { name: /ui/i })).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByRole("checkbox", { name: /ui/i })); await flush(); });
    expect(onToggle).toHaveBeenCalledWith("ui", true);
  });
});
