import { act, StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pdfMockState = vi.hoisted(() => ({
  deferredPageLoads: new Map<number, (height?: number) => void>(),
  deferPageLoads: false,
  // Like react-pdf, the mocked page reports a render per width/rotation; a
  // deferred report stands in for pdf.js still drawing the page.
  deferredPageRenders: new Map<number, () => void>(),
  deferPageRenders: false,
  deferredTextLayers: new Map<number, (fail?: boolean) => void>(),
  deferTextLayers: false,
  // Every document the mock loaded and every page proxy it handed out, to see what the viewer releases.
  documents: [] as { destroy: () => Promise<void>; file?: string; wasmUrl?: string }[],
  pageProxies: new Map<number, { cleanup: () => boolean }>(),
  nativeRotations: {} as Record<number, number>,
  resolveDeferredSearch: undefined as
    | ((value: { items: readonly { str: string }[] }) => void)
    | undefined,
}));

type MockOutlineNode = {
  dest: string | readonly unknown[] | null;
  items: readonly MockOutlineNode[];
  title: string;
};

// Two levels; one string (named) destination, one explicit array destination,
// and one item whose named destination does not exist in the document.
const MOCK_OUTLINE: readonly MockOutlineNode[] = [
  {
    dest: "intro",
    items: [
      {
        dest: [{ gen: 0, num: 3 }, { name: "XYZ" }],
        items: [],
        title: "Background",
      },
    ],
    title: "Introduction",
  },
  { dest: "missing", items: [], title: "Dangling" },
];

vi.mock("react-pdf", () => ({
  Document: ({
    children,
    file,
    options,
    onItemClick,
    onLoadSuccess,
  }: {
    children: React.ReactNode;
    file?: string;
    options?: { wasmUrl?: string };
    onItemClick?: (input: {
      dest?: unknown;
      pageIndex: number;
      pageNumber: number;
    }) => void;
    onLoadSuccess?: (document: {
      getDestination: (id: string) => Promise<readonly unknown[] | null>;
      getOutline: () => Promise<readonly MockOutlineNode[] | null>;
      getPage: (page: number) => Promise<{
        getTextContent: () => Promise<{
          items: readonly { str: string }[];
        }>;
      }>;
      getPageIndex: (ref: unknown) => Promise<number>;
      loadingTask: { destroy: () => Promise<void> };
      numPages: number;
    }) => void;
  }) => {
    const called = useRef(false);
    const [ready, setReady] = useState(!file?.includes("deferred"));
    useEffect(() => {
      if (called.current) return;
      called.current = true;
      pdfMockState.nativeRotations = file?.includes("mixed-native-rotation")
        ? { 1: 90, 2: 270 }
        : {};
      pdfMockState.deferPageLoads = Boolean(file?.includes("late-page-load"));
      const numPages = file?.includes("large") ? 12 : 3;
      const destroy = vi.fn(async () => undefined);
      pdfMockState.documents.push({ destroy, file, wasmUrl: options?.wasmUrl });
      onLoadSuccess?.({
        getDestination: async (id) =>
          id === "intro" ? [{ gen: 0, num: 2 }, { name: "Fit" }] : null,
        getOutline: async () =>
          file?.includes("outline") ? MOCK_OUTLINE : null,
        getPageIndex: async (ref) => {
          const num = (ref as { num?: number }).num;
          if (num === undefined) throw new Error("Not a page reference");
          return num - 1;
        },
        getPage: async (page) => ({
          getTextContent: async () => {
            if (file?.includes("deferred-search")) {
              return await new Promise<{ items: readonly { str: string }[] }>(
                (resolve) => {
                  pdfMockState.resolveDeferredSearch = resolve;
                },
              );
            }
            return {
              items:
                page === 1
                  ? [{ str: "alpha beta alpha" }]
                  : page === 2
                    ? [{ str: "gamma alpha" }]
                    : [],
            };
          },
        }),
        loadingTask: { destroy },
        numPages,
      });
      setReady(true);
    }, [file, onLoadSuccess, options]);
    return (
      <div className="react-pdf__Document">
        {ready && file?.includes("internal-link") ? (
          <button
            aria-label="Internal PDF link to page 3"
            onClick={() => onItemClick?.({ pageIndex: 2, pageNumber: 3 })}
            type="button"
          >
            Internal link
          </button>
        ) : null}
        {ready ? children : null}
      </div>
    );
  },
  Page: ({
    onLoadSuccess,
    onRenderSuccess,
    onRenderTextLayerError,
    onRenderTextLayerSuccess,
    pageNumber,
    renderTextLayer,
    rotate,
    width,
  }: {
    onLoadSuccess?: (page: {
      cleanup: () => boolean;
      rotate: number;
      getViewport: () => { height: number; width: number };
    }) => void;
    onRenderSuccess?: () => void;
    onRenderTextLayerError?: (error: Error) => void;
    onRenderTextLayerSuccess?: () => void;
    pageNumber: number;
    renderTextLayer?: boolean;
    rotate?: number;
    width?: number;
  }) => {
    const nativeRotation = pdfMockState.nativeRotations[pageNumber] ?? 0;
    useEffect(() => {
      // Like pdf.js, one proxy per page of the document, whichever <Page> loads it.
      const proxy = pdfMockState.pageProxies.get(pageNumber) ?? { cleanup: vi.fn(() => true) };
      pdfMockState.pageProxies.set(pageNumber, proxy);
      const reportLoaded = (height = 800) => onLoadSuccess?.({
        cleanup: proxy.cleanup,
        getViewport: () => nativeRotation === 90 || nativeRotation === 270
          ? { height: 600, width: 800 }
          : { height, width: 600 },
        rotate: nativeRotation,
      });
      if (pdfMockState.deferPageLoads) {
        pdfMockState.deferredPageLoads.set(pageNumber, reportLoaded);
        return () => {
          if (pdfMockState.deferredPageLoads.get(pageNumber) === reportLoaded)
            pdfMockState.deferredPageLoads.delete(pageNumber);
        };
      }
      reportLoaded();
    }, [nativeRotation, onLoadSuccess]);
    // The render report uses the callback from the render that started it,
    // exactly as react-pdf's canvas effect does, so it is left out of the deps.
    useEffect(() => {
      const reportRendered = () => onRenderSuccess?.();
      if (pdfMockState.deferPageRenders) {
        pdfMockState.deferredPageRenders.set(pageNumber, reportRendered);
        return () => {
          if (pdfMockState.deferredPageRenders.get(pageNumber) === reportRendered)
            pdfMockState.deferredPageRenders.delete(pageNumber);
        };
      }
      reportRendered();
    }, [pageNumber, rotate, width]);
    useEffect(() => {
      if (!renderTextLayer) return;
      const finish = (fail = false) => {
        if (fail) onRenderTextLayerError?.(new Error("No text"));
        else onRenderTextLayerSuccess?.();
      };
      if (!pdfMockState.deferTextLayers) return finish();
      pdfMockState.deferredTextLayers.set(pageNumber, finish);
      return () => {
        pdfMockState.deferredTextLayers.delete(pageNumber);
      };
    }, [onRenderTextLayerError, onRenderTextLayerSuccess, pageNumber, renderTextLayer, rotate, width]);
    return (
      <div className="react-pdf__Page" data-render-rotation={rotate} data-render-width={width}>
        <canvas className="react-pdf__Page__canvas" height={3} width={2} />
        <div className="react-pdf__Page__textContent">
          {pageNumber === 1
            ? "alpha beta alpha"
            : pageNumber === 2
              ? "gamma alpha"
              : `Selectable page ${pageNumber}`}
        </div>
      </div>
    );
  },
  Thumbnail: ({
    children,
    onItemClick,
    pageNumber,
    renderMode,
  }: {
    children?: React.ReactNode;
    onItemClick?: (input: { pageIndex: number; pageNumber: number }) => void;
    pageNumber: number;
    renderMode?: string;
  }) => (
    <a
      className="react-pdf__Thumbnail"
      data-render-mode={renderMode}
      href="#"
      onClick={(event) => {
        event.preventDefault();
        onItemClick?.({ pageIndex: pageNumber - 1, pageNumber });
      }}
    >
      {renderMode === "none" ? children : `Thumbnail ${pageNumber}`}
    </a>
  ),
  pdfjs: { GlobalWorkerOptions: {} },
}));

import { PdfCanvasViewer, type PdfCanvasViewerHandle } from "./PdfCanvasViewer";
import {
  canonicalPdfRect,
  displayedPdfRect,
  parsePdfRegionsLocator,
  pdfRegionLocatorForSelection,
  pdfSelectionText,
  type PdfSelection,
} from "./pdf-page-geometry";
import { PINCH_COMMIT_DELAY_MS } from "./pdf-zoom-gesture";

// Pinch tests drive the per-frame transform and the settle timeout by hand.
function useFakeGestureTimers() {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ],
  });
}

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const rangeGetClientRectsDescriptor = Object.getOwnPropertyDescriptor(
  Range.prototype,
  "getClientRects",
);

function renderViewer(
  props: Partial<React.ComponentProps<typeof PdfCanvasViewer>> = {},
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  return {
    container,
    root,
    render: (
      nextProps: React.ComponentProps<typeof PdfCanvasViewer> = {
        title: "A paper",
        url: "research-resource://paper.pdf",
        ...props,
      },
    ) => root.render(<PdfCanvasViewer {...nextProps} />),
  };
}

async function flushViewer() {
  await act(async () => {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  });
}

async function flushSearch() {
  await act(async () => {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 180));
    await Promise.resolve();
  });
}

async function flushSearchHighlight() {
  await act(async () => {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 40));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flushAnimationFrame() {
  await act(async () => {
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

// One ctrl+wheel notch (≈165%), then the settle delay that commits the zoom.
async function pinchAndCommit(region: HTMLElement) {
  useFakeGestureTimers();
  await act(async () => {
    region.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -50,
      }),
    );
  });
  await act(async () => {
    vi.advanceTimersByTime(16);
  });
  await act(async () => {
    vi.advanceTimersByTime(PINCH_COMMIT_DELAY_MS + 10);
  });
}

function isThumbnailGroup(element: Element | null) {
  return Boolean(
    element?.classList.contains("pdf-canvas-viewer__sidebar-scroll"),
  );
}

function mockIntersections() {
  type Intersections = (entries: Pick<IntersectionObserverEntry, "target" | "isIntersecting">[]) => void;
  const observers: Intersections[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: Intersections) { observers.push(callback); }
    observe() {}
    disconnect() {}
  });
  return observers;
}

function keydown(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  target.dispatchEvent(
    new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...init }),
  );
}

// jsdom does not lay out the virtual page stack. Use the viewer's actual
// shell dimensions so late page measurements can move later pages.
function mockPageStack(width: () => number) {
  vi.stubGlobal("ResizeObserver", undefined);
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
    return this.classList.contains("pdf-canvas-viewer__page-scroll") ? width() + 64 : width();
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (!this.dataset.pdfPageNumber) return new DOMRect(0, 0, width(), 700);
    const root = this.closest<HTMLElement>(".pdf-canvas-viewer__page-scroll")!;
    let top = 28 - root.scrollTop;
    for (let prev = this.previousElementSibling; prev instanceof HTMLElement; prev = prev.previousElementSibling) {
      top += parseFloat(prev.style.height) + 22;
    }
    return new DOMRect(0, top, parseFloat(this.style.width), parseFloat(this.style.height));
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
    configurable: true,
    value(this: HTMLElement, options: ScrollToOptions) { this.scrollTop = options.top ?? 0; },
  });
}

// jsdom has no canvas 2D context. Model the operations used for bitmap copies.
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage() {}, rotate() {}, translate() {} }) as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  vi.useRealTimers();
  pdfMockState.deferredPageLoads.clear();
  pdfMockState.deferPageLoads = false;
  pdfMockState.deferredPageRenders.clear();
  pdfMockState.deferPageRenders = false;
  pdfMockState.deferredTextLayers.clear();
  pdfMockState.deferTextLayers = false;
  pdfMockState.documents = [];
  pdfMockState.pageProxies.clear();
  pdfMockState.nativeRotations = {};
  pdfMockState.resolveDeferredSearch?.({ items: [] });
  pdfMockState.resolveDeferredSearch = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (rangeGetClientRectsDescriptor) {
    Object.defineProperty(
      Range.prototype,
      "getClientRects",
      rangeGetClientRectsDescriptor,
    );
  } else {
    Reflect.deleteProperty(Range.prototype, "getClientRects");
  }
});

describe("PdfCanvasViewer", () => {
  it("keeps PDF regions in canonical page coordinates across rotations", () => {
    const canonical = { height: 0.1, width: 0.3, x: 0.1, y: 0.2 };

    expect(displayedPdfRect(canonical, 90)).toEqual({
      height: 0.3,
      width: 0.1,
      x: 0.7,
      y: 0.1,
    });
    for (const rotation of [90, 180, 270]) {
      expect(
        canonicalPdfRect(displayedPdfRect(canonical, rotation), rotation),
      ).toEqual(canonical);
    }
  });

  it("renders a compact reader toolbar, continuous pages, and collapsible navigation", async () => {
    const view = renderViewer({ pageCount: 3, textLayer: "available" });
    await act(async () => {
      view.render();
    });
    await flushViewer();

    expect(pdfMockState.documents[0]?.wasmUrl).toBe("/pdfjs/wasm/");
    expect(
      view.container.querySelector('[aria-label="PDF reader toolbar"]'),
    ).toBeTruthy();
    expect(
      view.container.querySelectorAll(".pdf-canvas-viewer__page-shell"),
    ).toHaveLength(3);
    expect(
      view.container.querySelectorAll("[aria-label^='Go to page ']"),
    ).toHaveLength(3);
    expect(view.container.textContent).toContain("/ 3");

    expect(
      view.container.querySelector(".pdf-canvas-viewer__sidebar-heading")
        ?.textContent,
    ).toBe("Pages");
    expect(view.container.querySelector('[role="tablist"]')).toBeNull();

    const sidebarToggle = view.container.querySelector<HTMLButtonElement>(
      '[aria-label="Hide PDF sidebar"]',
    );
    await act(async () => sidebarToggle?.click());
    expect(
      view.container
        .querySelector(".pdf-canvas-viewer__body")
        ?.classList.contains("is-sidebar-collapsed"),
    ).toBe(true);

    await act(async () => view.root.unmount());
  });

  it("reports a flattened, page-resolved outline and skips unresolvable items", async () => {
    const onOutlineChange = vi.fn();
    const view = renderViewer({
      onOutlineChange,
      pageCount: 3,
      url: "research-resource://outline.pdf",
    });
    await act(async () => view.render());
    await flushViewer();

    expect(onOutlineChange).toHaveBeenLastCalledWith([
      { id: "outline:0", level: 1, page: 2, title: "Introduction" },
      { id: "outline:0.0", level: 2, page: 3, title: "Background" },
    ]);
    await act(async () => view.root.unmount());
  });

  it("reports an empty outline for a PDF without one", async () => {
    const onOutlineChange = vi.fn();
    const view = renderViewer({ onOutlineChange, pageCount: 3 });
    await act(async () => view.render());
    await flushViewer();

    expect(onOutlineChange).toHaveBeenLastCalledWith([]);
    await act(async () => view.root.unmount());
  });

  it("pinch-zooms with ctrl+wheel on the page region and leaves plain scrolling alone", async () => {
    const onReadingIntent = vi.fn();
    const view = renderViewer({ pageCount: 3, onReadingIntent });
    await act(async () => view.render());
    await flushViewer();

    const region = view.container.querySelector<HTMLElement>(
      '[role="region"][aria-label="PDF pages"]',
    )!;
    const zoomLevel = () =>
      Number.parseInt(
        view.container.querySelector('[aria-label="Zoom level"]')
          ?.textContent ?? "",
        10,
      );
    const fitWidthPressed = () =>
      view.container
        .querySelector('[aria-label="Fit page width"]')
        ?.getAttribute("aria-pressed");
    expect(zoomLevel()).toBe(100);
    expect(fitWidthPressed()).toBe("true");

    const plain = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: -50,
    });
    await act(async () => region.dispatchEvent(plain));
    await flushAnimationFrame();
    expect(plain.defaultPrevented).toBe(false);
    expect(onReadingIntent).toHaveBeenCalledTimes(1);
    expect(zoomLevel()).toBe(100);
    expect(fitWidthPressed()).toBe("true");

    const pages = view.container.querySelector<HTMLElement>(
      ".pdf-canvas-viewer__pages",
    )!;
    const renderedWidth = () =>
      view.container
        .querySelector(".react-pdf__Page")
        ?.getAttribute("data-render-width");
    const widthBeforePinch = renderedWidth();
    useFakeGestureTimers();
    const pinches = [0, 1].map(
      () =>
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          deltaY: -50,
        }),
    );
    await act(async () => {
      for (const pinch of pinches) region.dispatchEvent(pinch);
    });
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    expect(pinches.every((pinch) => pinch.defaultPrevented)).toBe(true);
    expect(onReadingIntent).toHaveBeenCalledTimes(1);
    // While the fingers are down only a CSS transform and the provisional
    // label move; the real zoom (and pdf.js render width) stays untouched.
    expect(zoomLevel()).toBeGreaterThan(100);
    expect(pages.style.transform).toMatch(/^scale\(/);
    expect(pages.style.willChange).toBe("transform");
    expect(fitWidthPressed()).toBe("true");
    expect(renderedWidth()).toBe(widthBeforePinch);

    await act(async () => {
      vi.advanceTimersByTime(PINCH_COMMIT_DELAY_MS + 10);
    });
    expect(zoomLevel()).toBeGreaterThan(100);
    expect(fitWidthPressed()).toBe("false");
    expect(pages.style.transform).toBe("");
    expect(renderedWidth()).not.toBe(widthBeforePinch);

    await act(async () => view.root.unmount());
  });

  it("keeps the document point under the cursor stable across a zoom commit", async () => {
    const view = renderViewer({ pageCount: 3 });
    await act(async () => view.render());
    await flushViewer();

    const root = view.container.querySelector<HTMLElement>(
      ".pdf-canvas-viewer__page-scroll",
    )!;
    const pages = view.container.querySelector<HTMLElement>(
      ".pdf-canvas-viewer__pages",
    )!;
    const zoomLevel = () =>
      view.container.querySelector('[aria-label="Zoom level"]')?.textContent;
    Object.defineProperties(root, {
      clientHeight: { configurable: true, value: 500 },
      clientWidth: { configurable: true, value: 800 },
      scrollLeft: { configurable: true, value: 0, writable: true },
      scrollTop: { configurable: true, value: 300, writable: true },
    });

    useFakeGestureTimers();
    await act(async () => {
      root.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: 200,
          clientY: 100,
          ctrlKey: true,
          deltaY: -50,
        }),
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    // exp(50 * 0.01) ≈ 1.6487, scaled around the cursor's document point.
    expect(zoomLevel()).toBe("165%");
    expect(pages.style.transformOrigin).toBe("200px 400px");
    expect(root.scrollTop).toBe(300);

    await act(async () => {
      vi.advanceTimersByTime(PINCH_COMMIT_DELAY_MS + 10);
    });
    expect(zoomLevel()).toBe("165%");
    expect(root.scrollTop).toBeCloseTo((300 + 100) * 1.65 - 100);
    expect(root.scrollLeft).toBeCloseTo((0 + 200) * 1.65 - 200);

    // Keyboard zoom commits at once and anchors on the viewport centre.
    const topBeforeKeyboard = root.scrollTop;
    await act(async () => keydown(window, "=", { metaKey: true }));
    expect(zoomLevel()).toBe("175%");
    expect(root.scrollTop).toBeCloseTo(
      (topBeforeKeyboard + 250) * (1.75 / 1.65) - 250,
    );

    await act(async () => view.root.unmount());
  });

  it("covers each rendered page with its previous bitmap until it re-renders at the committed zoom", async () => {
    // Twelve pages, three of them rendered: the overlays must follow the
    // rendered window, not the shells.
    pdfMockState.deferPageRenders = true;
    const view = renderViewer({
      pageCount: 12,
      url: "research-resource://large.pdf",
    });
    await act(async () => view.render());
    await flushViewer();

    const overlays = () =>
      view.container.querySelectorAll(".pdf-canvas-viewer__zoom-snapshot");
    const overlayBitmap = (page: number) =>
      view.container.querySelector(
        `[data-pdf-page-number="${page}"] .pdf-canvas-viewer__zoom-snapshot > canvas`,
      );
    const renderedWidth = () =>
      view.container
        .querySelector(".react-pdf__Page")
        ?.getAttribute("data-render-width");
    expect(view.container.querySelectorAll(".react-pdf__Page")).toHaveLength(3);
    expect(overlays()).toHaveLength(0);
    // A render report that belongs to the zoom before the commit.
    const staleReport = pdfMockState.deferredPageRenders.get(1)!;
    const widthBeforePinch = renderedWidth();

    const region = view.container.querySelector<HTMLElement>(
      '[role="region"][aria-label="PDF pages"]',
    )!;
    await pinchAndCommit(region);
    // The pages re-lay out at the new width and, in the same commit, every
    // rendered page is already covered by a copy of its previous bitmap.
    expect(renderedWidth()).not.toBe(widthBeforePinch);
    expect(overlays()).toHaveLength(3);
    expect(overlayBitmap(1)).toBeInstanceOf(HTMLCanvasElement);
    expect(overlayBitmap(4)).toBeNull();

    // A late report from the previous zoom does not uncover the page.
    await act(async () => staleReport());
    expect(overlays()).toHaveLength(3);

    await act(async () => pdfMockState.deferredPageRenders.get(1)?.());
    expect(overlayBitmap(1)).toBeNull();
    expect(overlays()).toHaveLength(2);
    await act(async () => {
      for (const report of pdfMockState.deferredPageRenders.values()) report();
    });
    expect(overlays()).toHaveLength(0);

    await act(async () => view.root.unmount());
  });

  it("re-renders without a snapshot when no canvas 2D context is available", async () => {
    // jsdom's own behaviour: the copy target cannot provide a context.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => null,
    );
    pdfMockState.deferPageRenders = true;
    const view = renderViewer({ pageCount: 3 });
    await act(async () => view.render());
    await flushViewer();

    const renderedWidth = () =>
      view.container
        .querySelector(".react-pdf__Page")
        ?.getAttribute("data-render-width");
    const widthBeforePinch = renderedWidth();
    await pinchAndCommit(
      view.container.querySelector<HTMLElement>(
        '[role="region"][aria-label="PDF pages"]',
      )!,
    );
    expect(renderedWidth()).not.toBe(widthBeforePinch);
    expect(
      view.container.querySelectorAll(".pdf-canvas-viewer__zoom-snapshot"),
    ).toHaveLength(0);

    await act(async () => view.root.unmount());
  });

  it("zooms with the command keyboard shortcuts", async () => {
    const view = renderViewer({ pageCount: 3 });
    await act(async () => view.render());
    await flushViewer();

    const zoomLevel = () =>
      view.container.querySelector('[aria-label="Zoom level"]')?.textContent;
    await act(async () => keydown(window, "=", { metaKey: true }));
    expect(zoomLevel()).toBe("110%");
    await act(async () => keydown(window, "-", { ctrlKey: true }));
    await act(async () => keydown(window, "-", { ctrlKey: true }));
    expect(zoomLevel()).toBe("90%");
    await act(async () => keydown(window, "0", { metaKey: true }));
    expect(zoomLevel()).toBe("100%");
    expect(
      view.container
        .querySelector('[aria-label="Fit page width"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    await act(async () => view.root.unmount());
  });

  it("reports the trailing page when the scroll range cannot align it to the top", async () => {
    const onPageChange = vi.fn();
    const onReadingIntent = vi.fn();
    const view = renderViewer({ onPageChange, onReadingIntent, pageCount: 3 });
    await act(async () => view.render());
    await flushViewer();

    const root = view.container.querySelector<HTMLElement>(
      ".pdf-canvas-viewer__page-scroll",
    )!;
    const pages = Array.from(
      view.container.querySelectorAll<HTMLElement>("[data-pdf-page-number]"),
    );
    Object.defineProperties(root, {
      clientHeight: { configurable: true, value: 500 },
      scrollHeight: { configurable: true, value: 800 },
      scrollTop: { configurable: true, value: 300, writable: true },
    });
    Object.defineProperty(root, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        bottom: 500,
        height: 500,
        left: 0,
        right: 800,
        top: 0,
        width: 800,
        x: 0,
        y: 0,
      }),
    });
    const pageRects = [
      { bottom: 300, top: -400 },
      { bottom: 900, top: 320 },
      { bottom: 1_500, top: 920 },
    ];
    for (const [index, page] of pages.entries()) {
      Object.defineProperty(page, "getBoundingClientRect", {
        configurable: true,
        value: () => ({
          ...pageRects[index],
          height: pageRects[index]!.bottom - pageRects[index]!.top,
          left: 0,
          right: 600,
          width: 600,
          x: 0,
          y: pageRects[index]!.top,
        }),
      });
    }

    await act(async () => root.dispatchEvent(new Event("scroll")));
    expect(onReadingIntent).not.toHaveBeenCalled();
    await act(async () => keydown(root, "PageDown"));
    await act(async () => root.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(onReadingIntent).toHaveBeenCalledTimes(2);
    expect(onPageChange).toHaveBeenLastCalledWith(2);
    expect(
      view.container.querySelector<HTMLInputElement>(
        '[aria-label="Current page"]',
      )?.value,
    ).toBe("2");

    await act(async () => view.root.unmount());
  });

  it("treats navigation as a transient drawer on narrow viewports", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        addEventListener: vi.fn(),
        matches: true,
        media: "(max-width: 760px)",
        onchange: null,
        removeEventListener: vi.fn(),
      })),
    );
    const compact = renderViewer({ pageCount: 3 });
    await act(async () => compact.render());
    await flushViewer();

    expect(
      compact.container
        .querySelector(".pdf-canvas-viewer__body")
        ?.classList.contains("is-sidebar-collapsed"),
    ).toBe(true);
    expect(
      compact.container.querySelector('[aria-label="Fit page width"]'),
    ).toBeTruthy();
    expect(
      compact.container
        .querySelector('[aria-label="Fit page width"]')
        ?.classList.contains("pdf-canvas-viewer__mobile-tool-button"),
    ).toBe(true);

    await act(async () => {
      compact.container
        .querySelector<HTMLButtonElement>('[aria-label="Show PDF sidebar"]')
        ?.click();
    });
    await flushViewer();
    expect(
      compact.container.querySelector('[aria-label="Dismiss PDF navigation"]'),
    ).toBeTruthy();
    expect(isThumbnailGroup(document.activeElement)).toBe(true);

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          cancelable: true,
          key: "Tab",
          shiftKey: true,
        }),
      );
    });
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Go to page 3",
    );
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { cancelable: true, key: "Tab" }),
      );
    });
    expect(isThumbnailGroup(document.activeElement)).toBe(true);

    await act(async () => {
      compact.container
        .querySelector<HTMLButtonElement>(
          '[aria-label="Dismiss PDF navigation"]',
        )
        ?.click();
    });
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Show PDF sidebar",
    );
    await act(async () => {
      compact.container
        .querySelector<HTMLButtonElement>('[aria-label="Show PDF sidebar"]')
        ?.click();
    });
    await flushViewer();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(
      compact.container
        .querySelector(".pdf-canvas-viewer__body")
        ?.classList.contains("is-sidebar-collapsed"),
    ).toBe(true);
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Show PDF sidebar",
    );
    await act(async () => {
      compact.container
        .querySelector<HTMLButtonElement>('[aria-label="Show PDF sidebar"]')
        ?.click();
    });
    await flushViewer();
    await act(async () => {
      compact.container
        .querySelector<HTMLAnchorElement>('[aria-label="Go to page 2"]')
        ?.click();
    });
    await flushViewer();
    expect(
      compact.container
        .querySelector(".pdf-canvas-viewer__body")
        ?.classList.contains("is-sidebar-collapsed"),
    ).toBe(true);
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "PDF pages",
    );
    expect(
      compact.container.querySelector(
        '[role="separator"][aria-label="Resize PDF navigation sidebar"]',
      ),
    ).toBeNull();
    await act(async () => compact.root.unmount());

    const restored = renderViewer({
      initialState: { sidebarOpen: true },
      pageCount: 3,
    });
    await act(async () => restored.render());
    await flushViewer();
    expect(
      restored.container
        .querySelector(".pdf-canvas-viewer__body")
        ?.classList.contains("is-sidebar-collapsed"),
    ).toBe(true);
    await act(async () => restored.root.unmount());
  });

  it("preserves intrinsic PDF page rotation and composes reader rotation", async () => {
    const view = renderViewer({
      pageCount: 3,
      url: "research-resource://mixed-native-rotation.pdf",
    });
    await act(async () => view.render());
    await flushViewer();

    const renderedPages = () => Array.from(
      view.container.querySelectorAll<HTMLElement>(".react-pdf__Page"),
    );
    expect(renderedPages()[0]?.dataset.renderRotation).toBe("90");
    expect(renderedPages()[1]?.dataset.renderRotation).toBe("270");

    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('[aria-label="Rotate clockwise"]')
        ?.click();
    });
    expect(renderedPages()[0]?.dataset.renderRotation).toBe("180");
    expect(renderedPages()[1]?.dataset.renderRotation).toBe("0");

    await act(async () => view.root.unmount());
  });

  it("keeps the distant target and reading offset through a rotation", async () => {
    mockPageStack(() => 900);
    const ref: React.RefObject<PdfCanvasViewerHandle | null> = { current: null };
    const view = renderViewer({ ref, url: "research-resource://large.pdf" });
    await act(async () => view.render());
    await flushViewer();
    await act(async () => ref.current!.goToPage(8));
    const target = view.container.querySelector<HTMLElement>('[data-pdf-page-number="8"]')!;
    const scroller = view.container.querySelector<HTMLElement>(".pdf-canvas-viewer__page-scroll")!;
    await act(async () => {
      scroller.scrollTop += target.getBoundingClientRect().height * 0.25;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await act(async () => view.container
      .querySelector<HTMLButtonElement>('[aria-label="Rotate clockwise"]')!.click());
    const bounds = target.getBoundingClientRect();
    expect(bounds.top + bounds.height * 0.25).toBeCloseTo(24);
    expect(target.classList.contains("is-current")).toBe(true);
    await act(async () => view.root.unmount());
  });

  it("reuses a rotated page without turning the sidebar preview sideways", async () => {
    const rotate = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => ({ drawImage() {}, translate() {}, rotate }) as unknown as CanvasRenderingContext2D,
    );
    const view = renderViewer({ initialState: { rotation: 90 } });
    await act(async () => view.render());
    const thumbnail = view.container.querySelector<HTMLCanvasElement>('[data-pdf-thumbnail-page="1"] canvas')!;
    expect([thumbnail.width, thumbnail.height]).toEqual([3, 2]);
    expect(rotate).toHaveBeenCalledWith(-Math.PI / 2);
    await act(async () => view.root.unmount());
  });

  it("measures the page viewport after the PDF document mounts its children", async () => {
    const observedNodes: Element[] = [];
    class ResizeObserverMock {
      constructor(private readonly callback: ResizeObserverCallback) {}

      disconnect() {}

      observe(node: Element) {
        observedNodes.push(node);
        Object.defineProperty(node, "clientWidth", {
          configurable: true,
          value: 1280,
        });
        this.callback([], this as unknown as ResizeObserver);
      }

      unobserve() {}
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverMock);
    const view = renderViewer({
      pageCount: 3,
      url: "research-resource://deferred.pdf",
    });

    await act(async () => view.render());
    await flushViewer();

    const observedPageScrolls = observedNodes.filter((node) =>
      node.classList.contains("pdf-canvas-viewer__page-scroll"),
    );
    expect(observedPageScrolls).toHaveLength(1);
    expect(
      view.container
        .querySelector(".react-pdf__Page")
        ?.getAttribute("data-render-width"),
    ).toBe("1216");

    await act(async () => view.root.unmount());
  });

  it("keeps the saved page and offset when the PDF first measures its width and then resizes", async () => {
    let width = 1440;
    mockPageStack(() => width);
    const onReaderStateChange = vi.fn();
    const view = renderViewer({
      initialState: { page: 12, pageOffset: 0.25, sidebarOpen: false },
      onReaderStateChange,
      pageCount: 12,
      url: "research-resource://deferred-large.pdf",
    });
    await act(async () => view.render());
    await flushViewer();
    const assertPosition = () => {
      const page = view.container.querySelector<HTMLElement>('[data-pdf-page-number="12"]')!.getBoundingClientRect();
      expect(page.top + page.height * 0.25).toBeCloseTo(24);
      expect(onReaderStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ page: 12, pageOffset: 0.25 }));
    };
    assertPosition();
    const scroller = view.container.querySelector<HTMLElement>(".pdf-canvas-viewer__page-scroll")!;
    await act(async () => {
      width = 920;
      window.dispatchEvent(new Event("resize"));
      // Intermediate layout can clamp the scroll offset before the next width commits.
      scroller.scrollTop /= 2;
      scroller.dispatchEvent(new Event("scroll"));
      width = 680;
      window.dispatchEvent(new Event("resize"));
    });
    assertPosition();
    await act(async () => view.root.unmount());
  });

  it("keeps the latest page-number jump aligned when neighboring pages finish loading", async () => {
    mockPageStack(() => 720);
    const view = renderViewer({
      pageCount: 12,
      url: "research-resource://late-page-load-large.pdf",
    });
    await act(async () => view.render());
    await flushViewer();
    const input = view.container.querySelector<HTMLInputElement>('[aria-label="Current page"]')!;
    const scroller = view.container.querySelector<HTMLElement>(".pdf-canvas-viewer__page-scroll")!;
    const target = view.container.querySelector<HTMLElement>('[data-pdf-page-number="9"]')!;
    for (const page of ["8", "9"]) {
      await act(async () => setInputValue(input, page));
      await act(async () => keydown(input, "Enter"));
    }
    expect(target.getBoundingClientRect().top).toBe(24);
    // First a tall preceding page, then a shorter one, after the reader
    // has already started scrolling into the requested page.
    await act(async () => pdfMockState.deferredPageLoads.get(8)!(960));
    expect(target.getBoundingClientRect().top).toBe(24);
    await act(async () => {
      scroller.scrollTop += 40;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(input.value).toBe("9");
    expect(target.classList.contains("is-current")).toBe(true);
    await act(async () => pdfMockState.deferredPageLoads.get(7)!(800));
    expect(target.getBoundingClientRect().top).toBeCloseTo(24 - 40);
    expect(view.container.querySelector('[aria-label="Back to page 8"]')).not.toBeNull();
    await act(async () => view.root.unmount());
  });

  it("retains the region-specific viewport lead while the preceding shell is measured", async () => {
    mockPageStack(() => 720);
    const ref: React.RefObject<PdfCanvasViewerHandle | null> = { current: null };
    const view = renderViewer({ ref, url: "research-resource://late-page-load-large.pdf" });
    await act(async () => view.render());
    await flushViewer();
    const scroller = view.container.querySelector<HTMLElement>(".pdf-canvas-viewer__page-scroll")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 700 });
    const target = view.container.querySelector<HTMLElement>('[data-pdf-page-number="9"]')!;
    await act(async () => ref.current!.goToLocator("pdf-region:v1:9:0.1,0.5,0.1,0.1"));
    for (const page of [9, 8]) {
      await act(async () => pdfMockState.deferredPageLoads.get(page)!(800));
      const rect = target.getBoundingClientRect();
      expect(rect.top + rect.height * 0.5).toBeCloseTo(700 * 0.28);
    }
    await act(async () => view.root.unmount());
  });

  it("honors initialPage and exposes programmatic page navigation", async () => {
    const scrollTo = vi.fn(function (
      this: HTMLElement,
      options: ScrollToOptions,
    ) {
      this.scrollTop = Number(options.top ?? 0);
    });
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const onPageChange = vi.fn();
    const viewerRef = {
      current: null,
    } as React.RefObject<PdfCanvasViewerHandle | null>;
    const view = renderViewer({
      initialPage: 2,
      onPageChange,
      pageCount: 3,
    });

    await act(async () => {
      view.root.render(
        <PdfCanvasViewer
          initialPage={2}
          onPageChange={onPageChange}
          pageCount={3}
          ref={viewerRef}
          title="A paper"
          url="research-resource://paper.pdf"
        />,
      );
    });
    await flushViewer();

    expect(
      view.container
        .querySelector('[aria-current="page"]')
        ?.getAttribute("aria-label"),
    ).toBe("Go to page 2");
    expect(scrollTo).toHaveBeenCalled();
    expect(scrollIntoView).not.toHaveBeenCalled();

    await act(async () => {
      viewerRef.current?.goToPage(3);
      await Promise.resolve();
    });
    expect(scrollTo).toHaveBeenLastCalledWith({ behavior: "auto", top: 0 });
    expect(onPageChange).toHaveBeenCalledWith(3);

    const zoomIn = view.container.querySelector<HTMLButtonElement>(
      '[aria-label="Zoom in"]',
    );
    await act(async () => zoomIn?.click());
    expect(
      view.container.querySelector('[aria-label="Zoom level"]')?.textContent,
    ).toBe("110%");

    await act(async () => view.root.unmount());
  });

  it("keeps an exact return path after an explicit PDF jump", async () => {
    const scrollTo = vi.fn(function (
      this: HTMLElement,
      options: ScrollToOptions,
    ) {
      this.scrollTop = Number(options.top ?? 0);
    });
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });
    const onReaderStateChange = vi.fn();
    const view = renderViewer({
      initialState: { page: 1, pageOffset: 0.4 },
      onReaderStateChange,
      pageCount: 3,
      url: "research-resource://internal-link.pdf",
    });

    await act(async () => {
      view.root.render(
        <PdfCanvasViewer
          initialState={{ page: 1, pageOffset: 0.4 }}
          onReaderStateChange={onReaderStateChange}
          pageCount={3}
          title="A paper"
          url="research-resource://internal-link.pdf"
        />,
      );
    });
    await flushViewer();

    expect(
      view.container.querySelector('[aria-label^="Back to page"]'),
    ).toBeNull();
    await act(async () =>
      view.container
        .querySelector<HTMLButtonElement>(
          '[aria-label="Internal PDF link to page 3"]',
        )
        ?.click(),
    );
    const back = view.container.querySelector<HTMLButtonElement>(
      '[aria-label="Back to page 1"]',
    );
    expect(back).not.toBeNull();
    expect(back?.textContent).toContain("Back · page 1");

    await act(async () => back?.click());
    expect(
      view.container.querySelector('[aria-label^="Back to page"]'),
    ).toBeNull();
    expect(onReaderStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, pageOffset: 0.4 }),
    );
    expect(document.activeElement).toBe(
      view.container.querySelector<HTMLElement>(
        ".pdf-canvas-viewer__page-scroll",
      ),
    );

    await act(async () => view.root.unmount());
  });

  it("does not reinterpret an observed page echo as a new navigation", async () => {
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });
    const viewerRef = {
      current: null,
    } as React.RefObject<PdfCanvasViewerHandle | null>;
    const view = renderViewer({ pageCount: 3 });
    await act(async () => {
      view.root.render(
        <PdfCanvasViewer
          initialPage={1}
          pageCount={3}
          ref={viewerRef}
          title="A paper"
          url="research-resource://paper.pdf"
        />,
      );
    });
    await flushViewer();

    await act(async () => viewerRef.current?.goToPage(2));
    scrollTo.mockClear();
    await act(async () => {
      view.root.render(
        <PdfCanvasViewer
          initialPage={2}
          pageCount={3}
          ref={viewerRef}
          title="A paper"
          url="research-resource://paper.pdf"
        />,
      );
    });
    await flushViewer();

    expect(scrollTo).not.toHaveBeenCalled();
    expect(
      view.container
        .querySelector('[aria-current="page"]')
        ?.getAttribute("aria-label"),
    ).toBe("Go to page 2");
    await act(async () => view.root.unmount());
  });

  it("waits for both layers of the latest jump and reuses the first page bitmap in the sidebar", async () => {
    const observers = mockIntersections();
    const ref: React.RefObject<PdfCanvasViewerHandle | null> = { current: null };
    const view = renderViewer({ ref, url: "research-resource://large.pdf" });
    await act(async () => view.render());
    await flushViewer();
    const thumb = (n: number) =>
      view.container.querySelector<HTMLElement>(`[data-pdf-thumbnail-page="${n}"]`)!;
    const intersect = (n: number, isIntersecting: boolean) =>
      observers[0]!([{ target: thumb(n), isIntersecting }]);
    await act(async () => intersect(1, true));
    const firstBitmap = thumb(1).querySelector("canvas");
    expect(firstBitmap).not.toBeNull();
    expect(thumb(1).querySelector(".react-pdf__Thumbnail")?.getAttribute("data-render-mode")).toBe("none");

    pdfMockState.deferPageRenders = true;
    pdfMockState.deferTextLayers = true;
    await act(async () => ref.current!.goToPage(6));
    const stale = pdfMockState.deferredPageRenders.get(6)!;
    const staleText = pdfMockState.deferredTextLayers.get(6)!;
    await act(async () => ref.current!.goToPage(10));
    await act(async () => stale());
    await act(async () => staleText());
    const text = pdfMockState.deferredTextLayers.get(10)!;
    expect([...pdfMockState.deferredPageRenders.keys()]).toEqual([10]);
    expect(thumb(10).querySelector("button")?.getAttribute("aria-current")).toBe("page");
    expect(thumb(1).querySelector("canvas")).toBe(firstBitmap);
    await act(async () => pdfMockState.deferredPageRenders.get(10)!());
    expect(observers).toHaveLength(1);
    expect(pdfMockState.deferredTextLayers.get(10)).toBe(text);
    expect([...pdfMockState.deferredPageRenders.keys()]).toEqual([10]);
    await act(async () => text());
    expect([...pdfMockState.deferredPageRenders.keys()]).toEqual([10]);
    expect(observers).toHaveLength(2);
    const neighbor = view.container.querySelector('[data-pdf-page-number="11"]')!;
    await act(async () => observers[1]!([{ target: neighbor, isIntersecting: false }]));
    expect([...pdfMockState.deferredPageRenders.keys()]).toEqual([10]);
    await act(async () => observers[1]!([{ target: neighbor, isIntersecting: true }]));
    expect([...pdfMockState.deferredPageRenders.keys()].sort((a, b) => a - b)).toEqual([8, 9, 10, 11, 12]);
    await act(async () => {
      intersect(1, false);
      intersect(10, true);
    });
    expect(thumb(1).querySelector(".react-pdf__Thumbnail")).toBeNull();
    expect(thumb(10).querySelector(".react-pdf__Thumbnail")?.getAttribute("aria-current")).toBe("page");
    expect(thumb(10).querySelector("canvas")).not.toBeNull();
    await act(async () => view.root.unmount());
  });

  it("defers cover decoding while restoring a later page, then loads the sidebar after navigation settles", async () => {
    const observers = mockIntersections();
    vi.useFakeTimers();
    pdfMockState.deferTextLayers = true;
    const ref: React.RefObject<PdfCanvasViewerHandle | null> = { current: null };
    const view = renderViewer({ ref, initialPage: 6, url: "research-resource://large.pdf" });
    await act(async () => view.render());
    const cover = view.container.querySelector('[data-pdf-thumbnail-page="1"]')!;
    const mode = () => cover.querySelector(".react-pdf__Thumbnail")?.getAttribute("data-render-mode");
    await act(async () => observers[0]!([{ target: cover, isIntersecting: true }]));
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(mode()).toBe("none");
    expect([...pdfMockState.pageProxies.keys()]).toEqual([6]);
    await act(async () => pdfMockState.deferredTextLayers.get(6)!());
    await act(async () => ref.current!.goToPage(10));
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(mode()).toBe("none");
    await act(async () => pdfMockState.deferredTextLayers.get(10)!());
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(mode()).toBe("canvas");
    await act(async () => view.root.unmount());
  });

  it("ignores a previous jump's visibility callback and resumes prefetch on scroll intent", async () => {
    const callbacks = mockIntersections();
    const ref: React.RefObject<PdfCanvasViewerHandle | null> = { current: null };
    const view = renderViewer({ ref, url: "research-resource://large.pdf" });
    await act(async () => view.render());
    await flushViewer();
    await act(async () => ref.current!.goToPage(6));
    const previous = callbacks.at(-1)!;
    await act(async () => ref.current!.goToPage(10));
    const oldNeighbor = view.container.querySelector('[data-pdf-page-number="5"]')!;
    await act(async () => previous([{ target: oldNeighbor, isIntersecting: true }]));
    expect(pdfMockState.pageProxies.has(5)).toBe(false);
    expect(pdfMockState.pageProxies.has(9)).toBe(false);
    const scroll = view.container.querySelector(".pdf-canvas-viewer__page-scroll")!;
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    });
    expect(pdfMockState.pageProxies.has(9)).toBe(true);
    await act(async () => view.root.unmount());
  });

  it("restores the render window if text fails without a visibility observer", async () => {
    const ref: React.RefObject<PdfCanvasViewerHandle | null> = { current: null };
    const view = renderViewer({ ref, url: "research-resource://large.pdf" });
    await act(async () => view.render());
    await flushViewer();
    pdfMockState.deferTextLayers = true;
    await act(async () => ref.current!.goToPage(10));
    expect(pdfMockState.pageProxies.has(9)).toBe(false);
    await act(async () => pdfMockState.deferredTextLayers.get(10)!(true));
    expect(pdfMockState.pageProxies.has(9)).toBe(true);
    expect(view.container.textContent).toContain("could not render a selectable text layer");
    await act(async () => view.root.unmount());
  });

  it("resumes after canvas paint alone on scanned documents and falls back if a bitmap cannot be copied", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const ref: React.RefObject<PdfCanvasViewerHandle | null> = { current: null };
    const view = renderViewer({ ref, textLayer: "absent", url: "research-resource://large.pdf" });
    await act(async () => view.render());
    await flushViewer();
    pdfMockState.deferPageRenders = true;
    await act(async () => ref.current!.goToPage(10));
    const mode = () => view.container.querySelector('[data-pdf-thumbnail-page="10"] .react-pdf__Thumbnail')?.getAttribute("data-render-mode");
    expect(mode()).toBe("none");
    expect(pdfMockState.pageProxies.has(9)).toBe(false);
    await act(async () => pdfMockState.deferredPageRenders.get(10)!());
    expect(mode()).toBe("canvas");
    expect(pdfMockState.pageProxies.has(9)).toBe(true);
    await act(async () => view.root.unmount());
  });

  it("keeps all page shells while windowing full pages and thumbnails", async () => {
    const view = renderViewer({
      pageCount: 12,
      url: "research-resource://large.pdf",
    });
    await act(async () => view.render());
    await flushViewer();

    expect(
      view.container.querySelectorAll(".pdf-canvas-viewer__page-shell"),
    ).toHaveLength(12);
    expect(view.container.querySelectorAll(".react-pdf__Page")).toHaveLength(3);
    expect(
      view.container.querySelectorAll(".react-pdf__Thumbnail"),
    ).toHaveLength(5);

    const pageTen = view.container.querySelector<HTMLButtonElement>(
      '[aria-label="Go to page 10"]',
    );
    await act(async () => pageTen?.click());
    expect(
      Array.from(
        view.container.querySelectorAll(".react-pdf__Page__textContent"),
      ).map((element) => element.textContent?.trim()),
    ).toEqual([
      "Selectable page 8",
      "Selectable page 9",
      "Selectable page 10",
      "Selectable page 11",
      "Selectable page 12",
    ]);

    await act(async () => view.root.unmount());
  });

  it("cleans up the pages that leave the render window and destroys the document on unmount", async () => {
    const view = renderViewer({
      pageCount: 12,
      url: "research-resource://large.pdf",
    });
    await act(async () => view.render());
    await flushViewer();
    const cleanupOf = (page: number) => pdfMockState.pageProxies.get(page)?.cleanup;
    expect([1, 2, 3].map((page) => cleanupOf(page))).not.toContain(undefined);
    expect(cleanupOf(1)).not.toHaveBeenCalled();

    await act(async () =>
      view.container
        .querySelector<HTMLButtonElement>('[aria-label="Go to page 10"]')
        ?.click(),
    );
    for (const page of [1, 2, 3]) expect(cleanupOf(page)).toHaveBeenCalledTimes(1);
    for (const page of [8, 9, 10, 11, 12]) expect(cleanupOf(page)).not.toHaveBeenCalled();
    expect(pdfMockState.documents).toHaveLength(1);
    expect(pdfMockState.documents[0]!.destroy).not.toHaveBeenCalled();

    // Destroying the document frees the pages still on screen with it.
    await act(async () => view.root.unmount());
    await act(async () => Promise.resolve());
    expect(pdfMockState.documents[0]!.destroy).toHaveBeenCalledTimes(1);
    for (const page of [1, 2, 3]) expect(cleanupOf(page)).toHaveBeenCalledTimes(1);
  });

  it("destroys the previous document when the source changes", async () => {
    const view = renderViewer();
    await act(async () => view.render());
    await flushViewer();
    expect(pdfMockState.documents).toHaveLength(1);

    await act(async () =>
      view.render({ title: "Another paper", url: "research-resource://other.pdf" }),
    );
    await act(async () => Promise.resolve());
    expect(pdfMockState.documents[0]!.destroy).toHaveBeenCalledTimes(1);

    await act(async () => view.root.unmount());
  });

  it("keeps the document through Strict Mode's effect re-run and destroys it once on unmount", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <StrictMode>
          <PdfCanvasViewer title="A paper" url="research-resource://paper.pdf" />
        </StrictMode>,
      ),
    );
    await flushViewer();
    expect(pdfMockState.documents.length).toBeGreaterThan(0);
    for (const loaded of pdfMockState.documents) expect(loaded.destroy).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    await act(async () => Promise.resolve());
    for (const loaded of pdfMockState.documents) expect(loaded.destroy).toHaveBeenCalledTimes(1);
  });

  it("searches PDF.js text with keyboard navigation and reports scanned PDFs", async () => {
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value(this: Range) {
        const top = this.startOffset > 0 ? 300 : 100;
        return [{
          bottom: top + 20,
          height: 20,
          left: 120,
          right: 240,
          top,
          width: 120,
          x: 120,
          y: top,
        }];
      },
    });
    const view = renderViewer({ pageCount: 3, textLayer: "available" });
    await act(async () => view.render());
    await flushViewer();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", metaKey: true }),
      );
    });
    const firstPage = view.container.querySelector<HTMLElement>(
      '[data-pdf-page-number="1"]',
    )!;
    Object.defineProperty(firstPage, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        bottom: 800,
        height: 800,
        left: 0,
        right: 600,
        top: 0,
        width: 600,
        x: 0,
        y: 0,
      }),
    });
    const input = view.container.querySelector<HTMLInputElement>(
      '[aria-label="Search text"]',
    )!;
    await act(async () => setInputValue(input, "alpha"));
    await flushSearch();
    await flushSearchHighlight();

    expect(view.container.textContent).toContain("1 / 3");
    expect(view.container.textContent).toContain("Match 1 of 3");
    expect(
      view.container.querySelector<HTMLElement>(
        ".pdf-canvas-viewer__search-region",
      )?.style.top,
    ).toBe("12.5%");
    const next = view.container.querySelector<HTMLButtonElement>(
      '[aria-label="Next search result"]',
    );
    await act(async () => next?.click());
    await flushSearchHighlight();
    expect(
      view.container.querySelector<HTMLElement>(
        ".pdf-canvas-viewer__search-region",
      )?.style.top,
    ).toBe("37.5%");
    await act(async () => next?.click());
    expect(view.container.textContent).toContain("3 / 3");
    expect(
      view.container
        .querySelector('[aria-current="page"]')
        ?.getAttribute("aria-label"),
    ).toBe("Go to page 2");

    await act(async () => view.root.unmount());

    const scanned = renderViewer({ pageCount: 3, textLayer: "absent" });
    await act(async () => scanned.render());
    await flushViewer();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { ctrlKey: true, key: "f" }),
      );
    });
    expect(
      scanned.container.querySelector<HTMLInputElement>(
        '[aria-label="Search text"]',
      )?.disabled,
    ).toBe(true);
    expect(scanned.container.textContent).toContain("No searchable text layer");
    await act(async () => scanned.root.unmount());
  });

  it("cancels an in-flight full-document search when the search surface closes", async () => {
    const view = renderViewer({
      pageCount: 3,
      textLayer: "available",
      url: "research-resource://deferred-search.pdf",
    });
    await act(async () => view.render());
    await flushViewer();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", metaKey: true }),
      );
    });
    const input = view.container.querySelector<HTMLInputElement>(
      '[aria-label="Search text"]',
    )!;
    await act(async () => setInputValue(input, "alpha"));
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 160));
    });
    expect(pdfMockState.resolveDeferredSearch).toBeTypeOf("function");

    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('[aria-label="Close PDF search"]')
        ?.click();
      pdfMockState.resolveDeferredSearch?.({
        items: [{ str: "alpha beta alpha" }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      view.container.querySelector(".pdf-canvas-viewer__search-page-marker"),
    ).toBeNull();
    expect(
      view.container.querySelector(".pdf-canvas-viewer__search-region"),
    ).toBeNull();
    await act(async () => view.root.unmount());
  });

  it("restores and reports full reader state including intra-page offset", async () => {
    const onReaderStateChange = vi.fn();
    const view = renderViewer({
      initialState: {
        fitWidth: false,
        page: 1,
        pageOffset: 0.25,
        rotation: 0,
        sidebarOpen: false,
        zoom: 1.4,
      },
      onReaderStateChange,
      pageCount: 3,
    });
    await act(async () => view.render());
    await flushViewer();

    expect(
      view.container
        .querySelector(".pdf-canvas-viewer__body")
        ?.classList.contains("is-sidebar-collapsed"),
    ).toBe(true);
    expect(
      view.container.querySelector('[aria-label="Zoom level"]')?.textContent,
    ).toBe("140%");

    const root = view.container.querySelector<HTMLElement>(
      ".pdf-canvas-viewer__page-scroll",
    )!;
    const pages = Array.from(
      view.container.querySelectorAll<HTMLElement>("[data-pdf-page-number]"),
    );
    Object.defineProperty(root, "clientHeight", {
      configurable: true,
      value: 500,
    });
    Object.defineProperty(root, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        bottom: 500,
        height: 500,
        left: 0,
        right: 800,
        top: 0,
        width: 800,
        x: 0,
        y: 0,
      }),
    });
    Object.defineProperty(pages[0], "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        bottom: 424,
        height: 800,
        left: 0,
        right: 600,
        top: -376,
        width: 600,
        x: 0,
        y: -376,
      }),
    });
    Object.defineProperty(pages[1], "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        bottom: 1246,
        height: 800,
        left: 0,
        right: 600,
        top: 446,
        width: 600,
        x: 0,
        y: 446,
      }),
    });
    await act(async () => root.dispatchEvent(new Event("scroll")));

    expect(onReaderStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        fitWidth: false,
        page: 1,
        pageOffset: 0.5,
        sidebarOpen: false,
        sidebarView: "pages",
        zoom: 1.4,
      }),
    );
    await act(async () => view.root.unmount());
  });

  it("resizes the desktop navigation sidebar and reports the exact width", async () => {
    const onReaderStateChange = vi.fn();
    const view = renderViewer({ onReaderStateChange, pageCount: 3 });
    await act(async () => view.render());
    await flushViewer();

    const separator = view.container.querySelector<HTMLElement>(
      '[role="separator"][aria-label="Resize PDF navigation sidebar"]',
    );
    expect(separator).not.toBeNull();
    expect(separator?.getAttribute("aria-valuenow")).toBe("216");

    await act(async () => keydown(separator!, "End"));
    expect(separator?.getAttribute("aria-valuenow")).toBe("400");
    expect(onReaderStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ sidebarWidth: 400 }),
    );

    await act(async () => keydown(separator!, "Home"));
    expect(separator?.getAttribute("aria-valuenow")).toBe("180");

    await act(async () => {
      separator?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(separator?.getAttribute("aria-valuenow")).toBe("216");
    await act(async () => view.root.unmount());
  });

  it("reserves readable PDF canvas width inside a narrow desktop pane", async () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const view = renderViewer({ pageCount: 3 });
    await act(async () => view.render());
    await flushViewer();

    const body = view.container.querySelector<HTMLElement>(
      ".pdf-canvas-viewer__body",
    )!;
    Object.defineProperty(body, "clientWidth", {
      configurable: true,
      value: 808,
    });
    await act(async () => window.dispatchEvent(new Event("resize")));

    const separator = view.container.querySelector<HTMLElement>(
      '[role="separator"][aria-label="Resize PDF navigation sidebar"]',
    )!;
    expect(separator.getAttribute("aria-valuemax")).toBe("200");
    expect(separator.getAttribute("aria-valuenow")).toBe("200");
    expect(body.style.getPropertyValue("--pdf-reader-sidebar-width")).toBe(
      "200px",
    );
    await act(async () => view.root.unmount());
  });

  it("uses an accessible overlay drawer when the reader pane is too narrow", async () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const view = renderViewer({ pageCount: 3 });
    await act(async () => view.render());
    await flushViewer();

    const body = view.container.querySelector<HTMLElement>(
      ".pdf-canvas-viewer__body",
    )!;
    Object.defineProperty(body, "clientWidth", {
      configurable: true,
      value: 482,
    });
    await act(async () => window.dispatchEvent(new Event("resize")));

    expect(body.classList.contains("is-sidebar-overlay")).toBe(true);
    expect(body.classList.contains("is-sidebar-collapsed")).toBe(true);
    expect(
      view.container.querySelector(
        '[role="separator"][aria-label="Resize PDF navigation sidebar"]',
      ),
    ).toBeNull();

    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('[aria-label="Show PDF sidebar"]')
        ?.click();
    });
    await flushViewer();
    expect(
      view.container
        .querySelector('[aria-label="PDF navigation sidebar"]')
        ?.getAttribute("role"),
    ).toBe("dialog");
    expect(
      view.container.querySelector('[aria-label="Dismiss PDF navigation"]'),
    ).toBeTruthy();
    await act(async () => view.root.unmount());
  });

  it("returns focus to the toggle when a layout transition hides navigation", async () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const view = renderViewer({ pageCount: 3 });
    await act(async () => view.render());
    await flushViewer();

    let bodyWidth = 808;
    const body = view.container.querySelector<HTMLElement>(
      ".pdf-canvas-viewer__body",
    )!;
    Object.defineProperty(body, "clientWidth", {
      configurable: true,
      get: () => bodyWidth,
    });
    await act(async () => window.dispatchEvent(new Event("resize")));

    view.container
      .querySelector<HTMLElement>(".pdf-canvas-viewer__sidebar-scroll")
      ?.focus();
    bodyWidth = 780;
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Show PDF sidebar",
    );

    bodyWidth = 808;
    await act(async () => window.dispatchEvent(new Event("resize")));
    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('[aria-label="Hide PDF sidebar"]')
        ?.click();
    });
    bodyWidth = 780;
    await act(async () => window.dispatchEvent(new Event("resize")));
    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('[aria-label="Show PDF sidebar"]')
        ?.click();
    });
    await flushViewer();
    expect(isThumbnailGroup(document.activeElement)).toBe(true);

    bodyWidth = 808;
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Show PDF sidebar",
    );
    await act(async () => view.root.unmount());
  });

  it("returns one-page normalized text selections and blocks cross-page selections", async () => {
    const view = renderViewer({ pageCount: 3, textLayer: "available" });
    const viewerRef = {
      current: null,
    } as React.RefObject<PdfCanvasViewerHandle | null>;
    await act(async () => {
      view.root.render(
        <PdfCanvasViewer
          pageCount={3}
          ref={viewerRef}
          title="A paper"
          url="research-resource://paper.pdf"
        />,
      );
    });
    await flushViewer();

    const pages = Array.from(
      view.container.querySelectorAll<HTMLElement>("[data-pdf-page-number]"),
    );
    const firstText = pages[0]!.querySelector(
      ".react-pdf__Page__textContent",
    )!.firstChild!;
    const range = document.createRange();
    range.setStart(firstText, 0);
    range.setEnd(firstText, firstText.textContent!.length);
    Object.defineProperty(pages[0], "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        left: 100,
        top: 50,
        right: 500,
        bottom: 850,
        width: 400,
        height: 800,
      }),
    });
    Object.defineProperty(range, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        left: 140,
        top: 130,
        right: 340,
        bottom: 170,
        width: 200,
        height: 40,
      }),
    });
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    expect(viewerRef.current?.readSelection()).toEqual({
      height: 0.05,
      kind: "selection",
      pageNumber: 1,
      rects: [{
        height: 0.05,
        width: 0.5,
        x: 0.1,
        y: 0.1,
      }],
      text: "alpha beta alpha",
      width: 0.5,
      x: 0.1,
      y: 0.1,
    });

    const secondText = pages[1]!.querySelector(
      ".react-pdf__Page__textContent",
    )!.firstChild!;
    const crossPageRange = document.createRange();
    crossPageRange.setStart(firstText, 0);
    crossPageRange.setEnd(secondText, secondText.textContent!.length);
    selection.removeAllRanges();
    selection.addRange(crossPageRange);
    expect(viewerRef.current?.readSelection()).toEqual({
      kind: "blocked",
      reason: "Select text from one page at a time to create an excerpt.",
    });
    selection.removeAllRanges();

    await act(async () => view.root.unmount());
  });

  it("draws host regions on their page shells and keeps them under rotation", async () => {
    const view = renderViewer({
      activeRegionId: "u1",
      pageCount: 3,
      regions: [
        { color: "#ffd400", id: "h1", locator: "pdf-regions:v1:1:0.1,0.2,0.3,0.1" },
        {
          color: "rebeccapurple",
          id: "u1",
          kind: "underline",
          locator: "pdf-region:v1:2:0.2,0.3,0.4,0.05",
        },
      ],
    });
    await act(async () => view.render());
    await flushViewer();

    const boxesOn = (page: number) =>
      Array.from(
        view.container.querySelectorAll<HTMLElement>(
          `[data-pdf-page-number="${page}"] .pdf-canvas-viewer__annotation-region`,
        ),
      );
    expect(
      view.container.querySelectorAll(".pdf-canvas-viewer__annotation-region"),
    ).toHaveLength(2);

    const [highlight] = boxesOn(1);
    expect(highlight?.dataset.annotationId).toBe("h1");
    expect(highlight?.classList.contains("is-highlight")).toBe(true);
    expect(highlight?.classList.contains("is-active")).toBe(false);
    expect(highlight?.style.left).toBe("10%");
    expect(highlight?.style.top).toBe("20%");
    expect(highlight?.style.width).toBe("30%");
    expect(highlight?.style.height).toBe("10%");
    expect(highlight?.style.getPropertyValue("--pdf-annotation-color")).toBe(
      "#ffd400",
    );

    const [underline] = boxesOn(2);
    expect(underline?.dataset.annotationId).toBe("u1");
    expect(underline?.classList.contains("is-underline")).toBe(true);
    expect(underline?.classList.contains("is-active")).toBe(true);
    expect(underline?.getAttribute("aria-current")).toBe("true");
    expect(boxesOn(3)).toHaveLength(0);

    // Locators stay canonical; the drawn box follows the reader rotation.
    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('[aria-label="Rotate clockwise"]')
        ?.click();
    });
    const [rotated] = boxesOn(1);
    expect(rotated?.style.left).toBe("70%");
    expect(rotated?.style.top).toBe("10%");
    expect(rotated?.style.width).toBe("10%");
    expect(rotated?.style.height).toBe("30%");

    await act(async () => view.root.unmount());
  });

  it("reports the region id when one of its boxes is clicked", async () => {
    const onRegionActivate = vi.fn();
    const view = renderViewer({
      onRegionActivate,
      pageCount: 3,
      regions: [
        {
          color: "#0af",
          id: "c1",
          kind: "comment",
          locator: "pdf-regions:v1:1:0.1,0.1,0.2,0.05;0.1,0.16,0.4,0.05",
        },
      ],
    });
    await act(async () => view.render());
    await flushViewer();

    const boxes = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>(
        '[data-annotation-id="c1"]',
      ),
    );
    expect(boxes).toHaveLength(2);
    await act(async () => boxes[1]?.click());
    expect(onRegionActivate).toHaveBeenCalledTimes(1);
    expect(onRegionActivate).toHaveBeenCalledWith("c1");

    await act(async () => view.root.unmount());
  });

  it("skips regions whose locator does not parse without failing the render", async () => {
    const view = renderViewer({
      pageCount: 3,
      regions: [
        { color: "#f00", id: "future", locator: "pdf-regions:v9:1:0,0,1,1" },
        { color: "#f00", id: "garbage", locator: "not a locator" },
        { color: "#0f0", id: "ok", locator: "pdf-region:v1:1:0.5,0.5,0.2,0.2" },
      ],
    });
    await act(async () => view.render());
    await flushViewer();

    const boxes = Array.from(
      view.container.querySelectorAll<HTMLElement>(
        ".pdf-canvas-viewer__annotation-region",
      ),
    );
    expect(boxes.map((box) => box.dataset.annotationId)).toEqual(["ok"]);

    await act(async () => view.root.unmount());
  });

  it("encodes a selection as a pdf-regions locator that parses back", () => {
    const selection: PdfSelection = {
      height: 0.3,
      kind: "selection",
      pageNumber: 4,
      rects: [
        { height: 0.05, width: 0.33333, x: 0.1234, y: 0.2 },
        // Collapses to nothing at locator precision, so it is left out.
        { height: 0.05, width: 0.00001, x: 0.1, y: 0.3 },
      ],
      text: "  alpha \n\n beta  ",
      width: 0.5,
      x: 0.1,
      y: 0.2,
    };

    const locator = pdfRegionLocatorForSelection(selection);
    expect(locator).toBe("pdf-regions:v1:4:0.1234,0.2000,0.3333,0.0500");
    expect(parsePdfRegionsLocator(locator!)).toEqual([
      { height: 0.05, page: 4, width: 0.3333, x: 0.1234, y: 0.2 },
    ]);
    expect(pdfSelectionText(selection)).toBe("alpha beta");

    // More rectangles than a locator carries: fall back to the bounds.
    const tooMany: PdfSelection = {
      ...selection,
      rects: Array.from({ length: 129 }, (_, index) => ({
        height: 0.001,
        width: 0.2,
        x: 0.1,
        y: 0.2 + index * 0.002,
      })),
    };
    expect(pdfRegionLocatorForSelection(tooMany)).toBe(
      "pdf-regions:v1:4:0.1000,0.2000,0.5000,0.3000",
    );

    const blocked: PdfSelection = { kind: "blocked", reason: "one page" };
    expect(pdfRegionLocatorForSelection(blocked)).toBeUndefined();
    expect(pdfSelectionText(blocked)).toBeUndefined();
  });
});
