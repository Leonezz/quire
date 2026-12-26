// @vitest-environment jsdom
import { useEffect, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadReaderState, readerStateKey, saveReaderState } from "@read/reader-pdf";
import type { Annotation, MaterialRecord, MaterialView } from "../../shared/contracts";
import { readerFor } from "./testContent";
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

import { resolveViewAnnotations } from "./mirroredAnnotations";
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
