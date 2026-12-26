import { act } from "react";
import { createRoot } from "react-dom/client";
import katex from "katex";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MathFormula } from "./MathFormula";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const RENDER_MARGIN = "900px 600px";
const EVICT_MARGIN = "2400px 1200px";

type ObserverRecord = {
  callback: IntersectionObserverCallback;
  margin: string;
  observed: Set<Element>;
  observer: IntersectionObserver;
};

function installMockIntersectionObserver() {
  const records: ObserverRecord[] = [];

  class MockIntersectionObserver implements IntersectionObserver {
    readonly root: Element | Document | null;
    readonly rootMargin: string;
    readonly thresholds: ReadonlyArray<number> = [0];
    private readonly record: ObserverRecord;

    constructor(
      callback: IntersectionObserverCallback,
      options?: IntersectionObserverInit,
    ) {
      this.root = options?.root ?? null;
      this.rootMargin = options?.rootMargin ?? "";
      this.record = {
        callback,
        margin: this.rootMargin,
        observed: new Set(),
        observer: this,
      };
      records.push(this.record);
    }

    observe(target: Element) {
      this.record.observed.add(target);
    }

    unobserve(target: Element) {
      this.record.observed.delete(target);
    }

    disconnect() {
      this.record.observed.clear();
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }

  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

  const findFor = (margin: string, target: Element) =>
    records.find((r) => r.margin === margin && r.observed.has(target));

  const isObserved = (margin: string, target: Element) =>
    Boolean(findFor(margin, target));

  const observedCount = (margin: string) =>
    records
      .filter((r) => r.margin === margin)
      .reduce((sum, r) => sum + r.observed.size, 0);

  const trigger = (
    margin: string,
    target: Element,
    isIntersecting: boolean,
    rect: { width: number; height: number } = { width: 0, height: 0 },
  ) => {
    const match = findFor(margin, target);
    if (!match) {
      throw new Error(`No observer for margin "${margin}" watching target.`);
    }
    const boundingClientRect = {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: rect.width,
      bottom: rect.height,
      width: rect.width,
      height: rect.height,
      toJSON: () => ({}),
    } as DOMRectReadOnly;
    match.callback(
      [
        {
          boundingClientRect,
          intersectionRatio: isIntersecting ? 1 : 0,
          intersectionRect: boundingClientRect,
          isIntersecting,
          rootBounds: null,
          target,
          time: 0,
        },
      ],
      match.observer,
    );
  };

  return { isObserved, observedCount, trigger };
}

function installManualRaf() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();

  const request = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((cb) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    });
  const cancel = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation((id) => {
      callbacks.delete(id);
    });

  const flush = async (passes = 2) => {
    for (let pass = 0; pass < passes; pass += 1) {
      await act(async () => {
        const pending = [...callbacks.entries()];
        callbacks.clear();
        for (const [, cb] of pending) {
          cb(performance.now());
        }
        await Promise.resolve();
      });
    }
  };

  const restore = () => {
    callbacks.clear();
    request.mockRestore();
    cancel.mockRestore();
  };

  return { flush, restore };
}

async function waitForCondition(
  condition: () => boolean,
  flush: (passes?: number) => Promise<void>,
  label: string,
) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (condition()) return;
    await flush(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

afterEach(() => {
  delete document.documentElement.dataset.render;
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("MathFormula off-screen eviction and fast re-hydration", () => {
  it("passes TeX verbatim to KaTeX and uses the planned fallback for rejected input", async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    const renderSpy = vi.spyOn(katex, "renderToString");
    const value = "\\newcommand{tr}{\\mathrm{tr}}\\tr \\undefinedOrdered";
    try {
      await act(async () => {
        root.render(<MathFormula display={false} format="tex" label="Trace" value={value} failure="See the source equation" />);
      });
      await waitForCondition(
        () => Boolean(document.querySelector("[data-plan-failure]")), async () => {}, "TeX failure",
      );
      expect(renderSpy).toHaveBeenCalledWith(value, expect.objectContaining({ trust: false, throwOnError: true }));
      expect(document.querySelector("[role=math]")?.textContent).toBe("See the source equation");
      expect(document.querySelector("[role=math]")?.getAttribute("data-reader-math-enhancement")).toBe("settled");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("evicts off-screen inline and display TeX formulas, stores measured dimensions, clears overflow focus, and re-observes for render", async () => {
    const io = installMockIntersectionObserver();
    const raf = installManualRaf();
    const viewport = document.createElement("div");
    viewport.className = "reader-viewport";
    document.body.appendChild(viewport);
    const root = createRoot(viewport);

    try {
      await act(async () => {
        root.render(
          <>
            <MathFormula
              display={false}
              format="tex"
              label="Inline evict formula"
              value={String.raw`a_{\text{evict},1} = x^2`}
            />
            <MathFormula
              display={true}
              format="tex"
              label="Display evict formula"
              value={String.raw`\sum_{i=1}^{n} b_{\text{evict},2} = y`}
            />
          </>,
        );
      });

      const inlineEl = viewport.querySelector<HTMLElement>(
        '[aria-label="Inline evict formula"]',
      )!;
      const displayEl = viewport.querySelector<HTMLElement>(
        '[aria-label="Display evict formula"]',
      )!;

      Object.defineProperties(displayEl, {
        clientWidth: { configurable: true, value: 200 },
        scrollWidth: { configurable: true, value: 420 },
      });

      await act(async () => {
        io.trigger(RENDER_MARGIN, inlineEl, true);
        io.trigger(RENDER_MARGIN, displayEl, true);
      });

      await waitForCondition(
        () =>
          inlineEl.getAttribute("data-reader-math-status") === "rendered" &&
          displayEl.getAttribute("data-reader-math-status") === "rendered",
        raf.flush,
        "initial TeX render",
      );
      await raf.flush(2);

      expect(inlineEl.querySelector(".katex")).not.toBeNull();
      expect(displayEl.querySelector(".katex")).not.toBeNull();
      expect(displayEl.getAttribute("data-reader-math-overflow")).toBe("true");
      expect(displayEl.tabIndex).toBe(0);
      expect(io.isObserved(EVICT_MARGIN, inlineEl)).toBe(true);
      expect(io.isObserved(EVICT_MARGIN, displayEl)).toBe(true);

      await act(async () => {
        io.trigger(EVICT_MARGIN, inlineEl, false, {
          width: 42.345,
          height: 18.5,
        });
        io.trigger(EVICT_MARGIN, displayEl, false, {
          width: 320,
          height: 64.25,
        });
      });
      await raf.flush(2);

      for (const el of [inlineEl, displayEl]) {
        expect(el.getAttribute("data-reader-math-status")).toBe("evicted");
        expect(el.getAttribute("data-reader-math-enhancement")).toBe("settled");
        expect(el.querySelector(".katex")).toBeNull();
        expect(el.querySelector(".reader-math-source")).toBeNull();
        expect(io.isObserved(EVICT_MARGIN, el)).toBe(false);
        expect(io.isObserved(RENDER_MARGIN, el)).toBe(true);
      }
      expect(inlineEl.style.getPropertyValue("--reader-math-evicted-w")).toBe(
        "42.34px",
      );
      expect(inlineEl.style.getPropertyValue("--reader-math-evicted-h")).toBe(
        "18.5px",
      );
      expect(displayEl.style.getPropertyValue("--reader-math-evicted-w")).toBe(
        "320px",
      );
      expect(displayEl.style.getPropertyValue("--reader-math-evicted-h")).toBe(
        "64.25px",
      );
      expect(displayEl.getAttribute("data-reader-math-overflow")).toBeNull();
      expect(displayEl.hasAttribute("tabindex")).toBe(false);
    } finally {
      await act(async () => root.unmount());
      raf.restore();
    }
  });

  it("re-hydrates an evicted TeX formula from katexHtmlCache without re-running katex.renderToString", async () => {
    const io = installMockIntersectionObserver();
    const raf = installManualRaf();
    const renderSpy = vi.spyOn(katex, "renderToString");
    const viewport = document.createElement("div");
    viewport.className = "reader-viewport";
    document.body.appendChild(viewport);
    const root = createRoot(viewport);

    try {
      await act(async () => {
        root.render(
          <MathFormula
            display={false}
            format="tex"
            label="Cached rehydrate formula"
            value={String.raw`r_{\text{rehydrate},99} = \alpha + 1`}
          />,
        );
      });

      const el = viewport.querySelector<HTMLElement>(
        '[aria-label="Cached rehydrate formula"]',
      )!;

      await act(async () => {
        io.trigger(RENDER_MARGIN, el, true);
      });
      await waitForCondition(
        () => el.getAttribute("data-reader-math-status") === "rendered",
        raf.flush,
        "initial cached test render",
      );
      expect(renderSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        io.trigger(EVICT_MARGIN, el, false, { width: 88, height: 20 });
      });
      await raf.flush(2);
      expect(el.getAttribute("data-reader-math-status")).toBe("evicted");
      expect(el.querySelector(".katex")).toBeNull();

      await act(async () => {
        io.trigger(RENDER_MARGIN, el, true);
      });
      await raf.flush(2);

      expect(el.getAttribute("data-reader-math-status")).toBe("rendered");
      expect(el.querySelector(".katex")).not.toBeNull();
      expect(renderSpy).toHaveBeenCalledTimes(1);
      expect(el.style.getPropertyValue("--reader-math-evicted-w")).toBe("");
      expect(el.style.getPropertyValue("--reader-math-evicted-h")).toBe("");
    } finally {
      await act(async () => root.unmount());
      raf.restore();
    }
  });

  it("cancels a pending eviction when the formula re-intersects before the rAF flushes", async () => {
    const io = installMockIntersectionObserver();
    const raf = installManualRaf();
    const viewport = document.createElement("div");
    viewport.className = "reader-viewport";
    document.body.appendChild(viewport);
    const root = createRoot(viewport);

    try {
      await act(async () => {
        root.render(
          <MathFormula
            display={false}
            format="tex"
            label="Cancel eviction formula"
            value={String.raw`c_{\text{cancel},7} = 3`}
          />,
        );
      });

      const el = viewport.querySelector<HTMLElement>(
        '[aria-label="Cancel eviction formula"]',
      )!;

      await act(async () => {
        io.trigger(RENDER_MARGIN, el, true);
      });
      await waitForCondition(
        () => el.getAttribute("data-reader-math-status") === "rendered",
        raf.flush,
        "cancel test render",
      );

      await act(async () => {
        io.trigger(EVICT_MARGIN, el, false, { width: 50, height: 18 });
        io.trigger(EVICT_MARGIN, el, true, { width: 50, height: 18 });
      });
      await raf.flush(2);

      expect(el.getAttribute("data-reader-math-status")).toBe("rendered");
      expect(el.querySelector(".katex")).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      raf.restore();
    }
  });

  it("keeps formulas intersecting an active non-collapsed selection mounted until selection clears", async () => {
    const io = installMockIntersectionObserver();
    const raf = installManualRaf();
    const viewport = document.createElement("div");
    viewport.className = "reader-viewport";
    document.body.appendChild(viewport);
    const root = createRoot(viewport);

    try {
      await act(async () => {
        root.render(
          <p>
            {"before "}
            <MathFormula
              display={false}
              format="tex"
              label="Selected formula"
              value={String.raw`s_{\text{select},4} = 5`}
            />
            {" after"}
          </p>,
        );
      });

      const p = viewport.querySelector("p")!;
      const el = viewport.querySelector<HTMLElement>(
        '[aria-label="Selected formula"]',
      )!;

      await act(async () => {
        io.trigger(RENDER_MARGIN, el, true);
      });
      await waitForCondition(
        () => el.getAttribute("data-reader-math-status") === "rendered",
        raf.flush,
        "selection guard render",
      );

      const range = document.createRange();
      range.setStart(p.firstChild!, 0);
      range.setEnd(p.lastChild!, 5);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      await act(async () => {
        io.trigger(EVICT_MARGIN, el, false, { width: 60, height: 19 });
      });
      await raf.flush(2);

      expect(el.getAttribute("data-reader-math-status")).toBe("rendered");
      expect(io.isObserved(EVICT_MARGIN, el)).toBe(true);

      selection.removeAllRanges();
      await act(async () => {
        io.trigger(EVICT_MARGIN, el, false, { width: 60, height: 19 });
      });
      await raf.flush(2);

      expect(el.getAttribute("data-reader-math-status")).toBe("evicted");
    } finally {
      await act(async () => root.unmount());
      raf.restore();
    }
  });

  it("blocks eviction for annotation CSS highlights while ignoring read-find highlights", async () => {
    const io = installMockIntersectionObserver();
    const raf = installManualRaf();
    const highlightRegistry = new Map<string, Iterable<AbstractRange>>();
    const cssDescriptor = Object.getOwnPropertyDescriptor(window, "CSS");
    Object.defineProperty(window, "CSS", {
      configurable: true,
      value: { ...(window.CSS ?? {}), highlights: highlightRegistry },
    });

    const viewport = document.createElement("div");
    viewport.className = "reader-viewport";
    document.body.appendChild(viewport);
    const root = createRoot(viewport);

    try {
      await act(async () => {
        root.render(
          <div>
            <p className="annotated">
              {"note "}
              <MathFormula
                display={false}
                format="tex"
                label="Annotated formula"
                value={String.raw`h_{\text{note},11} = 1`}
              />
              {" end"}
            </p>
            <p className="searched">
              {"find "}
              <MathFormula
                display={false}
                format="tex"
                label="Find formula"
                value={String.raw`h_{\text{find},12} = 2`}
              />
              {" end"}
            </p>
          </div>,
        );
      });

      const annotatedP = viewport.querySelector(".annotated")!;
      const searchedP = viewport.querySelector(".searched")!;
      const annotatedEl = viewport.querySelector<HTMLElement>(
        '[aria-label="Annotated formula"]',
      )!;
      const findEl = viewport.querySelector<HTMLElement>(
        '[aria-label="Find formula"]',
      )!;

      await act(async () => {
        io.trigger(RENDER_MARGIN, annotatedEl, true);
        io.trigger(RENDER_MARGIN, findEl, true);
      });
      await waitForCondition(
        () =>
          annotatedEl.getAttribute("data-reader-math-status") === "rendered" &&
          findEl.getAttribute("data-reader-math-status") === "rendered",
        raf.flush,
        "highlight guard render",
      );

      const noteRange = document.createRange();
      noteRange.setStart(annotatedP.firstChild!, 0);
      noteRange.setEnd(annotatedP.lastChild!, 3);
      highlightRegistry.set("read-note-highlight-yellow", new Set([noteRange]));

      const findRange = document.createRange();
      findRange.setStart(searchedP.firstChild!, 0);
      findRange.setEnd(searchedP.lastChild!, 3);
      highlightRegistry.set("read-find", new Set([findRange]));

      await act(async () => {
        io.trigger(EVICT_MARGIN, annotatedEl, false, { width: 55, height: 18 });
        io.trigger(EVICT_MARGIN, findEl, false, { width: 55, height: 18 });
      });
      await raf.flush(2);

      expect(annotatedEl.getAttribute("data-reader-math-status")).toBe(
        "rendered",
      );
      expect(findEl.getAttribute("data-reader-math-status")).toBe("evicted");
    } finally {
      if (cssDescriptor) {
        Object.defineProperty(window, "CSS", cssDescriptor);
      } else {
        Reflect.deleteProperty(window, "CSS");
      }
      await act(async () => root.unmount());
      raf.restore();
    }
  });

  it("does not evict a focused overflowing display formula", async () => {
    const io = installMockIntersectionObserver();
    const raf = installManualRaf();
    const viewport = document.createElement("div");
    viewport.className = "reader-viewport";
    document.body.appendChild(viewport);
    const root = createRoot(viewport);

    try {
      await act(async () => {
        root.render(
          <MathFormula
            display={true}
            format="tex"
            label="Focused formula"
            value={String.raw`f_{\text{focus},15} = 999`}
          />,
        );
      });

      const el = viewport.querySelector<HTMLElement>(
        '[aria-label="Focused formula"]',
      )!;
      Object.defineProperties(el, {
        clientWidth: { configurable: true, value: 180 },
        scrollWidth: { configurable: true, value: 420 },
      });

      await act(async () => {
        io.trigger(RENDER_MARGIN, el, true);
      });
      await waitForCondition(
        () => el.getAttribute("data-reader-math-status") === "rendered",
        raf.flush,
        "focused formula render",
      );
      await raf.flush(2);
      expect(el.tabIndex).toBe(0);

      el.focus();
      expect(document.activeElement).toBe(el);

      await act(async () => {
        io.trigger(EVICT_MARGIN, el, false, { width: 180, height: 48 });
      });
      await raf.flush(2);
      expect(el.getAttribute("data-reader-math-status")).toBe("rendered");

      el.blur();
      await act(async () => {
        io.trigger(EVICT_MARGIN, el, false, { width: 180, height: 48 });
      });
      await raf.flush(2);
      expect(el.getAttribute("data-reader-math-status")).toBe("evicted");
    } finally {
      await act(async () => root.unmount());
      raf.restore();
    }
  });

  it("renders eagerly and never registers for eviction in data-render harness mode", async () => {
    document.documentElement.dataset.render = "";
    const io = installMockIntersectionObserver();
    const raf = installManualRaf();
    const viewport = document.createElement("div");
    viewport.className = "reader-viewport";
    document.body.appendChild(viewport);
    const root = createRoot(viewport);

    try {
      await act(async () => {
        root.render(
          <MathFormula
            display={true}
            format="tex"
            label="Harness formula"
            value={String.raw`g_{\text{render},21} = 4`}
          />,
        );
      });

      const el = viewport.querySelector<HTMLElement>(
        '[aria-label="Harness formula"]',
      )!;

      await waitForCondition(
        () => el.getAttribute("data-reader-math-status") === "rendered",
        raf.flush,
        "harness eager render",
      );
      expect(io.observedCount(EVICT_MARGIN)).toBe(0);
    } finally {
      await act(async () => root.unmount());
      raf.restore();
    }
  });

  it("evicts and re-hydrates MathML formulas cleanly without flashing raw source", async () => {
    const io = installMockIntersectionObserver();
    const raf = installManualRaf();
    const viewport = document.createElement("div");
    viewport.className = "reader-viewport";
    document.body.appendChild(viewport);
    const root = createRoot(viewport);

    try {
      await act(async () => {
        root.render(
          <MathFormula
            display={false}
            format="mathml"
            label="MathML evict formula"
            value="<math><mi>y</mi><mo>=</mo><mn>2</mn></math>"
          />,
        );
      });

      const el = viewport.querySelector<HTMLElement>(
        '[aria-label="MathML evict formula"]',
      )!;

      await act(async () => {
        io.trigger(RENDER_MARGIN, el, true);
      });
      await waitForCondition(
        () => el.getAttribute("data-reader-math-status") === "rendered",
        raf.flush,
        "MathML initial render",
      );
      expect(el.querySelector("math")).not.toBeNull();

      await act(async () => {
        io.trigger(EVICT_MARGIN, el, false, { width: 55.2, height: 21.4 });
      });
      await raf.flush(2);

      expect(el.getAttribute("data-reader-math-status")).toBe("evicted");
      expect(el.querySelector("math")).toBeNull();
      expect(el.querySelector("code.reader-math-source")).toBeNull();
      expect(el.style.getPropertyValue("--reader-math-evicted-w")).toBe(
        "55.2px",
      );
      expect(el.style.getPropertyValue("--reader-math-evicted-h")).toBe(
        "21.4px",
      );

      await act(async () => {
        io.trigger(RENDER_MARGIN, el, true);
      });
      await raf.flush(2);

      expect(el.getAttribute("data-reader-math-status")).toBe("rendered");
      expect(el.querySelector("math")).not.toBeNull();
      expect(el.style.getPropertyValue("--reader-math-evicted-w")).toBe("");
      expect(el.style.getPropertyValue("--reader-math-evicted-h")).toBe("");
    } finally {
      await act(async () => root.unmount());
      raf.restore();
    }
  });
});
