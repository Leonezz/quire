// @vitest-environment jsdom
import { useEffect, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadReaderState, readerStateKey, saveReaderState } from "@read/reader-pdf";
import type { Annotation, MaterialRecord, MaterialView } from "../../shared/contracts";
import { readerFor, readerText } from "./testContent";
import { parseLocator } from "@read/content/locator";
import { ReaderPlanSurface } from "@read/reader";
import { prepareReaderOutput, promotedAnchor } from "../../shared/reader-output";
import { mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));
// react-pdf is a dependency of the viewer package, not of the desktop app.
const reactPdf = await vi.hoisted(async () => {
  const { createRequire } = await vi.importActual<{ createRequire: (path: string) => { resolve: (name: string) => string } }>("node:module");
  return createRequire(createRequire(import.meta.url).resolve("@read/reader-pdf")).resolve("react-pdf");
});
vi.mock(reactPdf, () => ({
  pdfjs: {},
  Document: ({ children, onLoadSuccess }: { children: ReactNode; onLoadSuccess: (pdf: unknown) => void }) => {
    useEffect(() => {
      // A cross-view jump can arrive before PDF.js finishes reading the document.
      void Promise.resolve().then(() => onLoadSuccess({ numPages: 15, getOutline: async () => null, loadingTask: { destroy: async () => {} } }));
    }, [onLoadSuccess]);
    return children;
  },
  Page: () => null,
  Thumbnail: () => null,
}));
vi.mock("./pdfQuoteSearch", () => ({ revealPdfQuote: async ({ goToPage }: { goToPage: (page: number) => void }) => { goToPage(15); return true; } }));

import { anchorPlacement, capturePassage, resolveViewAnnotations } from "./mirroredAnnotations";
import { PdfReaderView } from "./PdfReaderView";
import { MaterialReader } from "./MaterialReader";
import { contentOfRecord } from "./materialViews";
import { useMaterialView } from "./useMaterialView";
import { clearQuoteJumpReport } from "./quoteJump";

const quality = { completeness: "declared_full" as const, conformance: "conformant" as const, identityConfidence: "strong" as const, safety: "safe" as const, warnings: [] };
const ID = "5f725f31bdf00001";
const pdfReady: MaterialView = { id: "pdf", label: "PDF", url: "https://example.org/a.pdf", mediaType: "application/pdf", status: "ready", fetchedAt: "2026-09-19T00:00:00.000Z", pdf: { pages: 15, byteLength: 10, textLayer: "available" } };

const annotation = (partial: Partial<Annotation> & Pick<Annotation, "id" | "locator" | "quote">): Annotation => ({ materialId: ID, kind: "highlight", color: "#ffd400", createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z", ...partial });
const pdfNote = annotation({ id: "p1", view: "pdf", locator: "pdf-regions:v1:2:0.1200,0.1000,0.7600,0.0180", quote: "in conjunction with a recurrent network" });

function record(views: MaterialView[]): MaterialRecord {
  const extracted = { kind: "preprint" as const, title: "Attention Is All You Need" };
  return { id: ID, url: "https://example.org/a.pdf", finalUrl: "https://example.org/a.pdf", title: "Attention Is All You Need", fetchedAt: "2026-09-18T00:00:00.000Z", origin: "web", tags: [], kind: "preprint", problems: [], views, primaryView: "pdf", readyViews: views.filter((view) => view.status === "ready").map((view) => view.id), extracted, meta: extracted, mediaType: "application/pdf", readingMinutes: 30, quality };
}

afterEach(() => { cleanup(); clearQuoteJumpReport(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

describe("Reader selection identity", () => {
  const owner = { kind: "material", materialId: ID, view: "web" } as const;
  function prepare(reader: MaterialRecord["reader"], context: Parameters<typeof prepareReaderOutput>[1] = { owner }) {
    const output = prepareReaderOutput(reader, context);
    if (!output.ok || !output.selections) throw new Error("Missing interactive plan");
    return { output, host: output.selections };
  }
  function select(first: Node, start: number, last: Node, end: number) {
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.setStart(first, start);
    range.setEnd(last, end);
    selection.removeAllRanges();
    selection.addRange(range);
    return selection;
  }

  it("binds a repeated quote to its actual leaves, across both policies, without generated labels or host chrome", () => {
    const reader = readerFor([
      { id: "first", func: "par", body: [{ id: "dup", func: "text", text: "👩‍🔬e\u0301 note" }] },
      { id: "second", func: "par", body: [
        { id: "lead", func: "text", text: "A👩‍🔬" },
        { id: "strong", func: "strong", body: [{ id: "accent", func: "text", text: "e\u0301" }] },
        { id: "tail", func: "text", text: " note." },
      ] },
    ]);
    const { output, host } = prepare(reader, { policy: "full", owner });
    const { container: root, rerender } = render(<><button>Toolbar</button><ReaderPlanSurface plan={output.plan} eager /></>);
    const [, lead, , tail] = root.querySelectorAll<HTMLElement>("[data-plan-text]");
    const capture = capturePassage(root, select(lead!.firstChild!, 2, tail!.firstChild!, 5), host)!;
    expect(capture.quote).toBe("👩‍🔬e\u0301 note");
    expect(parseLocator(capture.locator)).toMatchObject({
      schema: "content.locator.v1", context: { owner, revision: output.plan.key.revision },
      targets: [
        { node: "lead", range: { unit: "scalar", start: 1, end: 4 } },
        { node: "accent", range: { unit: "scalar", start: 0, end: 2 } },
        { node: "tail", range: { unit: "scalar", start: 0, end: 5 } },
      ],
    });
    expect(host.search(capture.quote)).toBeUndefined();
    expect(capturePassage(root, select(root.querySelector("button")!.firstChild!, 0, tail!.firstChild!, 5), host)).toBeUndefined();
    const focused = prepare(reader);
    rerender(<ReaderPlanSurface plan={focused.output.plan} eager />);
    const placed = anchorPlacement(root, focused.host, capture, []);
    if (placed.status !== "current") throw new Error("Lost same-revision selection");
    expect(placed.range.toString()).toBe(capture.quote);
    expect(root.querySelectorAll("p")[1]!.contains(placed.range.startContainer)).toBe(true);
    expect(anchorPlacement(root, focused.host, { ...capture, quote: "mismatch" }, [])).toEqual({ status: "unplaced" });
    for (const other of [{ ...owner, materialId: "0000000000012345" }, { ...owner, view: "markdown" as const }]) {
      expect(prepare(reader, { owner: other }).host.resolve(capture)).toBeUndefined();
    }
    expect(promotedAnchor(capture, ID, { ...owner, materialId: "new-owner" }, readerText("Other revision"), undefined)).toBeUndefined();
    expect(resolveViewAnnotations([pdfNote], "web", "pdf", ID)).toEqual([]);
    expect(resolveViewAnnotations([pdfNote], "pdf", "pdf", "other")).toEqual([]);
  });

  it("uses only an exact explicit alignment when an entire passage moved to a new revision", () => {
    const old = prepare(readerText("Passage"));
    const note = old.host.capture(old.host.search("Passage")!.ranges)!;
    const changed = readerText("Moved Passage");
    const current = prepare(changed);
    expect(current.host.resolve(note)).toBeUndefined();
    const original = parseLocator(note.locator)!;
    const alignment = {
      schema: "content.alignment.v1" as const, from: original.context,
      to: { ...original.context, revision: current.output.plan.key.revision },
      links: [{
        source: original.targets, targets: [{ node: "text", range: { unit: "scalar" as const, start: 6, end: 13 } }],
        status: "exact" as const, method: "manual" as const, confidence: "high" as const,
      }],
    };
    expect(prepare(changed, { owner, alignment }).host.resolve(note)).toMatchObject({
      ranges: [{ start: 6, end: 13 }], text: "Passage",
    });
    for (const status of ["approximate", "ambiguous"] as const) {
      expect(prepare(changed, { owner, alignment: { ...alignment, links: [{ ...alignment.links[0]!, status }] } }).host.resolve(note)).toBeUndefined();
    }
  });

  it("keeps a note made in another translation reachable in focused reading", () => {
    const reader = readerFor(["English", "简体", "繁體"].map((text, i) => ({
      id: "group" + i, func: "q.group", purpose: "sequence", lang: ["en", "zh-Hans", "zh-Hant"][i]!,
      localeGroup: "translations", body: [
        { id: "par" + i, func: "par", body: [{ id: "t" + i, func: "text", text }] },
      ],
    })));
    const all = prepare(reader, { owner, policy: "full" });
    const note = all.host.capture(all.host.search("繁體")!.ranges)!;
    const { output } = prepare(reader, { owner, locales: ["zh-SG"] });
    const view = render(<ReaderPlanSurface plan={output.plan} eager />);
    expect(view.container.textContent).toBe("简体");
    const protectedOutput = output.protect?.([note]);
    if (!protectedOutput?.ok) throw new Error("Missing localized plan");
    view.rerender(<ReaderPlanSurface plan={protectedOutput.plan} eager />);
    expect(view.container.textContent).toBe("简体繁體");
    expect(anchorPlacement(view.container, protectedOutput.selections, note, []).status).toBe("current");
  });

  it("protects exactly the closed ancestors of a verified note", () => {
    const reader = readerFor(["Alpha", "Beta"].map((title, i) => ({
      id: "fold" + i, func: "q.disclosure", summary: [{ id: "summary" + i, func: "text", text: title }],
      body: [{ id: "par" + i, func: "par", body: [{ id: "label" + i, func: "text", text: "Inside " + title }] }],
    })));
    const { output, host } = prepare(reader);
    const note = host.capture(host.search("Inside Beta")!.ranges)!;
    expect(output.protect?.([{ ...note, quote: "something else" }])).toBe(output);
    const next = output.protect?.([note]);
    if (!next?.ok) throw new Error("Missing protected plan");
    expect(output.protect?.([note])).toBe(next);
    expect(next.plan.key.revision).toBe(output.plan.key.revision);
    expect(next.plan.key.outputIdentity).not.toBe(output.plan.key.outputIdentity);
    const { container } = render(<ReaderPlanSurface plan={next.plan} eager />);
    expect([...container.querySelectorAll("details")].map((d) => d.open)).toEqual([false, true]);
    expect(anchorPlacement(container, next.selections, note, []).status).toBe("current");
  });

  it("uses only a verified recording to relocate changed transcript text, never an ambiguous quote", () => {
    const clockOwner = { ...owner, view: "transcript" as const };
    const media = { kind: "audio", provider: "podcast", transcriptOrigin: "official", streamUrl: "https://example.org/source?a=private" } as const;
    const timed = (text: string, clock: string) => readerFor([{
      id: "turn", func: "q.utterance", body: [{ id: "par", func: "par", body: [{ id: "text", func: "text", text }] }],
    }], {
      meta: { id: "meta", extent: "full", primaryMedia: clock },
      resources: [{ id: clock, kind: "audio", variants: [{ id: "audio", mime: "audio/mp3", locator: { kind: "missing", reason: "Host" } }] }],
      relations: [{ kind: "timed", media: clock, from: "turn", startMs: 250, endMs: 1000 }],
    });
    const { host } = prepare(timed("Before old after", "initial"), { owner: clockOwner, media });
    expect(host.mediaClock).toMatch(/^m\.[a-f0-9]{64}$/);
    const note = { ...host.capture(host.search("old")!.ranges)!, mediaClock: host.mediaClock!, timeRange: [0.25, 1] as [number, number] };
    const update = timed("New punctuation.", "second");
    const { output, host: next } = prepare(update, { owner: clockOwner, media });
    const { container } = render(<ReaderPlanSurface plan={output.plan} eager />);
    expect(anchorPlacement(container, next, note, output.cues).status).toBe("stale");
    expect(next.resolve({ ...note, mediaClock: "different" })).toBeUndefined();
    expect(prepare(update, { owner: clockOwner, media: { ...media, streamUrl: "https://example.org/other" } }).host.resolve(note)).toBeUndefined();
    const ambiguous = prepare(timed("Before old after. Before old after", "another"), { owner: clockOwner, media });
    expect(ambiguous.host.resolve(note)).toBeUndefined();
    const generated = container.querySelector("button [data-plan-text]")!.firstChild!;
    expect(capturePassage(container, select(generated, 0, generated, 1), next)).toBeUndefined();
  });
});

describe("PDF reading position during passage lookup", () => {
  const key = readerStateKey(`${ID}:pdf`);
  const citation = { materialId: ID, quote: "A later passage", nonce: 1 };
  const currentPage = () => screen.getByLabelText<HTMLInputElement>("Current page");
  function turnPage(page: number) {
    fireEvent.change(currentPage(), { target: { value: String(page) } });
    fireEvent.keyDown(currentPage(), { key: "Enter" });
  }
  function readerProps() {
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL() { return "blob:paper"; }
      static override revokeObjectURL() {}
    });
    api.read = mockRead({ getMaterialBytes: async () => new Uint8Array([1]), listAnnotations: async () => [pdfNote] });
    saveReaderState(key, { ...loadReaderState(key), page: 8, pageOffset: 0.42, rotation: 90 });
    const material = { ...record([pdfReady]), pdf: pdfReady.pdf! };
    const { result } = renderHook(() => useMaterialView(material));
    return {
      material, content: contentOfRecord(material), views: result.current, onProgress: vi.fn(), onJumpDone: vi.fn(), handledQuoteJump: { current: undefined },
      onJumpAcross: vi.fn(), onOpenLink: vi.fn(), onOpenMaterial: vi.fn(), onMaterialSaved: vi.fn(), onReport: vi.fn(),
    };
  }

  it("shows a note on load without replacing the saved page and offset", async () => {
    const props = readerProps();
    const view = render(<PdfReaderView {...props} pendingJump={pdfNote} />);
    await act(async () => {});
    expect(currentPage().value).toBe("2");
    expect(props.onProgress).not.toHaveBeenCalled();
    view.unmount();
    expect(loadReaderState(key)).toMatchObject({ page: 8, pageOffset: 0.42 });
  });

  it("reads a linked PDF from its temporary bytes and restores its page only inside the history entry", async () => {
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL() { return "blob:linked-paper"; }
      static override revokeObjectURL() {}
    });
    const url = "https://example.org/blog";
    const source: MaterialRecord = {
      ...record([{ id: "web", label: "Web", url, mediaType: "text/html", status: "ready" }]),
      id: "aaaa2222bbbb3333", url, finalUrl: url, title: "Blog", primaryView: "web", mediaType: "text/html",
      reader: readerFor([{ id: "par", func: "par", body: [{
        id: "page", func: "link", purpose: "navigate", name: "Page three", dest: { kind: "url", url: pdfReady.url + "#page=3" },
        body: [{ id: "page-label", func: "text", text: "Page three" }],
      }] }]),
    };
    const target = { ...record([pdfReady]), pdf: pdfReady.pdf! };
    const getMaterialBytes = vi.fn(async () => new Uint8Array([1]));
    const discardPreview = vi.fn(async () => undefined);
    api.read = mockRead({
      getMaterial: async (id) => id === source.id ? source : target,
      getMaterialBytes, discardPreview, listAnnotations: vi.fn(async () => []),
      previewUrl: vi.fn(async () => ({ material: target, previewId: "token" })),
      savePreview: vi.fn(async () => target),
    });
    const external = vi.fn();
    const viewer = render(<MaterialReader id={source.id} onOpenLink={external} onOpenMaterial={vi.fn()} />);
    await act(async () => {});
    fireEvent.click(screen.getByText("Page three"));
    await act(async () => {});
    expect(currentPage().value).toBe("3");
    expect(getMaterialBytes).toHaveBeenCalledExactlyOnceWith(ID, "pdf", "token");
    expect(api.read.listAnnotations).not.toHaveBeenCalledWith(ID);
    turnPage(10);
    fireEvent.keyDown(document.body, { metaKey: true, key: "[" });
    await act(async () => {});
    expect(screen.getByText("Page three")).toBeTruthy();
    expect(localStorage.getItem(key)).toBeNull();
    fireEvent.keyDown(document.body, { metaKey: true, key: "]" });
    await act(async () => {});
    expect(currentPage().value).toBe("10");
    expect(api.read.previewUrl).toHaveBeenCalledTimes(1);
    expect(api.read.recordReadingEvent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save to library" }));
    await act(async () => {});
    expect(currentPage().value).toBe("10");
    expect(discardPreview).toHaveBeenCalledExactlyOnceWith("token");
    expect(getMaterialBytes).toHaveBeenCalledTimes(2);
    expect(external).not.toHaveBeenCalled();
    viewer.unmount();
    expect(loadReaderState(key).page).toBe(10);
  });

  it("keeps the last page read and the new zoom when opening a citation after reading", async () => {
    const props = readerProps();
    const view = render(<PdfReaderView {...props} />);
    await act(async () => {});
    turnPage(9);
    expect(props.onProgress).toHaveBeenLastCalledWith(8 / 15);
    props.onProgress.mockClear();
    view.rerender(<PdfReaderView {...props} jumpToQuote={citation} />);
    await act(async () => {});
    expect(currentPage().value).toBe("15");
    fireEvent.click(screen.getByLabelText("Zoom in"));
    expect(props.onProgress).not.toHaveBeenCalled();
    view.unmount();
    expect(loadReaderState(key)).toMatchObject({ page: 9, pageOffset: 0, rotation: 90, zoom: 1.1 });
    // The same citation must not replay after switching away and back to the PDF.
    render(<PdfReaderView {...props} jumpToQuote={citation} />);
    await act(async () => {});
    expect(currentPage().value).toBe("9");
  });

  it("resumes saving on a deliberate page turn after a lookup", async () => {
    const props = readerProps();
    const view = render(<PdfReaderView {...props} jumpToQuote={citation} />);
    await act(async () => {});
    expect(currentPage().value).toBe("15");
    turnPage(10);
    expect(props.onProgress).toHaveBeenLastCalledWith(9 / 15);
    view.unmount();
    expect(loadReaderState(key)).toMatchObject({ page: 10, pageOffset: 0 });
  });

  it("ignores automatic scrolling to the end until the reader scrolls", async () => {
    const props = readerProps();
    const view = render(<PdfReaderView {...props} jumpToQuote={citation} />);
    await act(async () => {});
    const pages = screen.getByLabelText("PDF pages");
    const last = pages.querySelector<HTMLElement>('[data-pdf-page-number="15"]')!;
    const bounds = vi.spyOn(last, "getBoundingClientRect");
    bounds.mockReturnValue(new DOMRect(0, -876, 600, 1000));
    fireEvent.scroll(pages);
    expect(props.onProgress).not.toHaveBeenCalled();
    fireEvent.wheel(pages, { deltaY: -400 });
    bounds.mockReturnValue(new DOMRect(0, -476, 600, 1000));
    fireEvent.scroll(pages);
    expect(props.onProgress).toHaveBeenLastCalledWith(14.5 / 15);
    view.unmount();
    expect(loadReaderState(key)).toMatchObject({ page: 15, pageOffset: 0.5 });
  });
});
