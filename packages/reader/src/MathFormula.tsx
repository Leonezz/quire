import {
  createElement,
  memo,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

const MAX_MATH_CHARACTERS = 10_000;
const MAX_KATEX_CACHE_ENTRIES = 512;
const MATH_FRAME_BUDGET_MS = 10;
const FORMULA_RESIZE_DEBOUNCE_MS = 100;
// Ignore subpixel rounding, but allow scrolling even for a short clipped suffix.
const MATH_OVERFLOW_TOLERANCE_PX = 1;

let katexLoaderPromise: Promise<typeof import("katex")["default"]> | undefined;
let loadedKatex: typeof import("katex")["default"] | undefined;
const katexHtmlCache = new Map<string, string>();

function loadKatex() {
  if (loadedKatex) return Promise.resolve(loadedKatex);
  if (!katexLoaderPromise) {
    katexLoaderPromise = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css"),
    ])
      .then(([module]) => {
        loadedKatex = module.default;
        return module.default;
      })
      .catch((error: unknown) => {
        katexLoaderPromise = undefined;
        throw error;
      });
  }
  return katexLoaderPromise;
}

function renderKatexHtml(
  katex: typeof import("katex")["default"],
  value: string,
  display: boolean,
): string {
  const key = `${display ? "1" : "0"}\0${value}`;
  const cached = katexHtmlCache.get(key);
  if (cached !== undefined) {
    katexHtmlCache.delete(key);
    katexHtmlCache.set(key, cached);
    return cached;
  }
  const html = katex.renderToString(texSourceForKatex(value), {
    displayMode: display,
    maxExpand: 1_000,
    maxSize: 50,
    output: "htmlAndMathml",
    strict: "ignore",
    throwOnError: true,
    trust: false,
  });
  katexHtmlCache.set(key, html);
  while (katexHtmlCache.size > MAX_KATEX_CACHE_ENTRIES) {
    const oldest = katexHtmlCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    katexHtmlCache.delete(oldest);
  }
  return html;
}

type QueuedMathTask = {
  run: () => void;
  cancelled: boolean;
};

const pendingMathTasks: QueuedMathTask[] = [];
let mathFlushFrame: number | undefined;

function flushMathTasks() {
  mathFlushFrame = undefined;
  const start =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  let executed = 0;
  while (pendingMathTasks.length > 0) {
    const task = pendingMathTasks.shift()!;
    if (task.cancelled) continue;
    task.run();
    executed += 1;
    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    if (executed >= 1 && now - start >= MATH_FRAME_BUDGET_MS) break;
  }
  if (pendingMathTasks.length > 0 && typeof window !== "undefined") {
    mathFlushFrame = window.requestAnimationFrame(flushMathTasks);
  }
}

function enqueueMathTask(run: () => void): () => void {
  const task: QueuedMathTask = { run, cancelled: false };
  pendingMathTasks.push(task);
  if (mathFlushFrame === undefined && typeof window !== "undefined") {
    mathFlushFrame = window.requestAnimationFrame(flushMathTasks);
  }
  return () => {
    task.cancelled = true;
  };
}

const mathVisibilityObservers = new Map<
  Element | null,
  { observer: IntersectionObserver; callbacks: Map<Element, () => void> }
>();

function shouldRenderMathEagerly(element: HTMLElement | null): boolean {
  return (
    !element ||
    typeof IntersectionObserver === "undefined" ||
    typeof window === "undefined" ||
    typeof window.requestAnimationFrame !== "function" ||
    element.ownerDocument.documentElement.hasAttribute("data-render")
  );
}

function observeMathVisibility(element: Element, onVisible: () => void): () => void {
  const scrollRoot = element.closest(".reader-viewport");
  let entry = mathVisibilityObservers.get(scrollRoot);
  if (!entry) {
    const callbacks = new Map<Element, () => void>();
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          if (!record.isIntersecting) continue;
          const callback = callbacks.get(record.target);
          if (!callback) continue;
          callbacks.delete(record.target);
          observer.unobserve(record.target);
          callback();
        }
        if (callbacks.size === 0) {
          observer.disconnect();
          mathVisibilityObservers.delete(scrollRoot);
        }
      },
      { root: scrollRoot, rootMargin: "900px 600px" },
    );
    entry = { observer, callbacks };
    mathVisibilityObservers.set(scrollRoot, entry);
  }
  const activeEntry = entry;
  activeEntry.callbacks.set(element, onVisible);
  activeEntry.observer.observe(element);
  return () => {
    activeEntry.callbacks.delete(element);
    activeEntry.observer.unobserve(element);
    if (activeEntry.callbacks.size === 0) {
      activeEntry.observer.disconnect();
      if (mathVisibilityObservers.get(scrollRoot) === activeEntry) {
        mathVisibilityObservers.delete(scrollRoot);
      }
    }
  };
}

type FormulaOverflowTarget = {
  element: HTMLElement;
  setOverflow: (overflowing: boolean) => void;
};

const allFormulaTargets = new Set<FormulaOverflowTarget>();
let windowResizeAttached = false;
let fontsReadyHooked = false;
const elementFormulaTargets = new Map<Element, Set<FormulaOverflowTarget>>();
let sharedFormulaResizeObserver: ResizeObserver | undefined;
const pendingResizeTargets = new Set<FormulaOverflowTarget>();
let pendingResizeFrame: number | undefined;
let pendingResizeTimer: ReturnType<typeof setTimeout> | undefined;

function measureFormulaBatch(targets: Iterable<FormulaOverflowTarget>) {
  // Pass 1: read layout dimensions for all targets together to avoid layout thrashing.
  const updates: Array<{ target: FormulaOverflowTarget; overflowing: boolean }> = [];
  for (const target of targets) {
    if (!target.element.isConnected) continue;
    const clientWidth = target.element.clientWidth;
    if (clientWidth === 0) continue;
    updates.push({
      target,
      overflowing:
        target.element.scrollWidth >
        clientWidth + MATH_OVERFLOW_TOLERANCE_PX,
    });
  }
  // Pass 2: apply all state updates after reads complete.
  for (const { target, overflowing } of updates) {
    target.setOverflow(overflowing);
  }
}

function handleSharedWindowResize() {
  scheduleDebouncedFormulaBatch(allFormulaTargets);
}

function scheduleFormulaBatch(targets: Iterable<FormulaOverflowTarget>) {
  for (const target of targets) pendingResizeTargets.add(target);
  if (pendingResizeFrame !== undefined) return;
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    pendingResizeFrame = window.requestAnimationFrame(() => {
      pendingResizeFrame = undefined;
      const batch = Array.from(pendingResizeTargets);
      pendingResizeTargets.clear();
      measureFormulaBatch(batch);
    });
  } else {
    const batch = Array.from(pendingResizeTargets);
    pendingResizeTargets.clear();
    measureFormulaBatch(batch);
  }
}

function scheduleDebouncedFormulaBatch(targets: Iterable<FormulaOverflowTarget>) {
  for (const target of targets) pendingResizeTargets.add(target);
  if (pendingResizeTimer !== undefined) clearTimeout(pendingResizeTimer);
  pendingResizeTimer = setTimeout(() => {
    pendingResizeTimer = undefined;
    scheduleFormulaBatch([]);
  }, FORMULA_RESIZE_DEBOUNCE_MS);
}

function observeFormulaOverflow(
  element: HTMLElement,
  setOverflow: (overflowing: boolean) => void,
): () => void {
  const target: FormulaOverflowTarget = { element, setOverflow };
  allFormulaTargets.add(target);

  if (!fontsReadyHooked && typeof document !== "undefined" && document.fonts?.ready) {
    fontsReadyHooked = true;
    void document.fonts.ready.then(() => {
      if (allFormulaTargets.size > 0) scheduleFormulaBatch(allFormulaTargets);
    });
  }

  if (typeof ResizeObserver !== "undefined") {
    sharedFormulaResizeObserver ??= new ResizeObserver((entries) => {
      const due = new Set<FormulaOverflowTarget>();
      for (const entry of entries) {
        const listeners = elementFormulaTargets.get(entry.target);
        if (listeners) for (const listener of listeners) due.add(listener);
      }
      if (due.size > 0) scheduleDebouncedFormulaBatch(due);
    });
    let set = elementFormulaTargets.get(element);
    if (!set) {
      set = new Set();
      elementFormulaTargets.set(element, set);
      sharedFormulaResizeObserver.observe(element);
    }
    set.add(target);
  } else if (!windowResizeAttached && typeof window !== "undefined") {
    // Fallback for environments without ResizeObserver (e.g. jsdom).
    window.addEventListener("resize", handleSharedWindowResize);
    windowResizeAttached = true;
  }

  scheduleFormulaBatch([target]);

  return () => {
    allFormulaTargets.delete(target);
    pendingResizeTargets.delete(target);
    const set = elementFormulaTargets.get(element);
    if (set) {
      set.delete(target);
      if (set.size === 0) {
        elementFormulaTargets.delete(element);
        sharedFormulaResizeObserver?.unobserve(element);
      }
    }
    if (allFormulaTargets.size === 0) {
      if (pendingResizeTimer !== undefined) {
        clearTimeout(pendingResizeTimer);
        pendingResizeTimer = undefined;
      }
      if (
        pendingResizeFrame !== undefined &&
        typeof window !== "undefined" &&
        typeof window.cancelAnimationFrame === "function"
      ) {
        window.cancelAnimationFrame(pendingResizeFrame);
        pendingResizeFrame = undefined;
      }
      if (windowResizeAttached && typeof window !== "undefined") {
        window.removeEventListener("resize", handleSharedWindowResize);
        windowResizeAttached = false;
      }
      if (sharedFormulaResizeObserver) {
        sharedFormulaResizeObserver.disconnect();
        sharedFormulaResizeObserver = undefined;
      }
    }
  };
}

/**
 * Some long-running RSS publishers emit MathJax-era macro declarations such
 * as `\newcommand{tr}{...}`. The first argument is not valid LaTeX (it should
 * be `\tr`), and a declaration inside an AMS row would also be scoped before
 * later rows use it. Converting only this malformed, bare-name shape to a
 * formula-local global definition preserves the source value while making the
 * intended macro available throughout the one KaTeX render.
 */
function texSourceForKatex(value: string) {
  return value.replace(
    /\\newcommand\s*\{\s*([A-Za-z@]+)\s*\}/g,
    (_declaration, name: string) => `\\gdef\\${name}`,
  );
}

const MATHML_ELEMENTS = new Set([
  "annotation",
  "math",
  "merror",
  "mfrac",
  "mi",
  "mn",
  "mo",
  "mover",
  "mmultiscripts",
  "mpadded",
  "mphantom",
  "mprescripts",
  "mroot",
  "mrow",
  "ms",
  "mspace",
  "none",
  "msqrt",
  "mstyle",
  "msub",
  "msubsup",
  "msup",
  "mtable",
  "mtd",
  "mtext",
  "mtr",
  "munder",
  "munderover",
  "semantics",
]);

const MATHML_ATTRIBUTES = new Set([
  "columnalign",
  "columnspan",
  "depth",
  "display",
  "displaystyle",
  "encoding",
  "height",
  "linethickness",
  "mathcolor",
  "mathsize",
  "mathvariant",
  "rowalign",
  "rowspan",
  "scriptlevel",
  "title",
  "width",
]);

function mathMlReactNode(node: Node, key: string): ReactNode | undefined {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType !== Node.ELEMENT_NODE) return undefined;
  const element = node as Element;
  const tagName = element.localName.toLowerCase();
  if (!MATHML_ELEMENTS.has(tagName)) return undefined;

  const attributes: Record<string, string> = { key };
  for (const attribute of Array.from(element.attributes)) {
    const name = attribute.localName.toLowerCase();
    if (!MATHML_ATTRIBUTES.has(name)) continue;
    attributes[
      name === "columnspan"
        ? "columnSpan"
        : name === "rowspan"
          ? "rowSpan"
          : name
    ] = attribute.value;
  }
  const children: ReactNode[] = [];
  for (const [index, child] of Array.from(element.childNodes).entries()) {
    const rendered = mathMlReactNode(child, `${key}-${index}`);
    if (rendered === undefined) return undefined;
    children.push(rendered);
  }
  return createElement(tagName, attributes, ...children);
}

function parseMathMl(value: string) {
  if (
    value.length > MAX_MATH_CHARACTERS ||
    /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/iu.test(value)
  ) {
    return undefined;
  }
  const parsed = new DOMParser().parseFromString(value, "application/xml");
  if (
    parsed.querySelector("parsererror") ||
    parsed.documentElement.localName !== "math"
  ) {
    return undefined;
  }
  return mathMlReactNode(parsed.documentElement, "math-root");
}

export const MathFormula = memo(function MathFormula({
  display,
  format,
  label,
  value,
}: {
  display: boolean;
  format: "mathml" | "tex";
  label: string | null;
  value: string;
}) {
  const containerRef = useRef<HTMLElement | null>(null);
  const formulaRef = useRef<HTMLElement | null>(null);
  const renderKey = `${format}:${display ? "display" : "inline"}:${value}`;
  const [mathMl, setMathMl] = useState<{
    key: string;
    node: ReactNode;
  }>();
  const [texState, setTexState] = useState<{
    key: string;
    status: "rendered" | "failed";
  }>();
  const Element = display ? "div" : "span";
  const currentMathMl = mathMl?.key === renderKey ? mathMl.node : undefined;
  const texIsRendered =
    texState?.key === renderKey && texState.status === "rendered";
  const texIsSettled = texState?.key === renderKey;
  const contentIsRendered = Boolean(currentMathMl || texIsRendered);
  const [hasOverflow, setHasOverflow] = useState(false);

  useEffect(() => {
    setMathMl(undefined);
    setTexState(undefined);
    if (value.length > MAX_MATH_CHARACTERS) return;
    let active = true;
    let cancelVisibility: (() => void) | undefined;
    let cancelTask: (() => void) | undefined;

    const runMathMl = () => {
      if (!active) return;
      const parsed = parseMathMl(value);
      if (parsed) setMathMl({ key: renderKey, node: parsed });
    };

    const runTexWith = (katex: typeof import("katex")["default"]) => {
      const container = containerRef.current;
      if (!active || !container) return;
      try {
        container.innerHTML = renderKatexHtml(katex, value, display);
        setTexState({ key: renderKey, status: "rendered" });
      } catch {
        container.replaceChildren();
        setTexState({ key: renderKey, status: "failed" });
      }
    };

    const activate = () => {
      if (!active) return;
      if (format === "mathml") {
        cancelTask = enqueueMathTask(runMathMl);
        return;
      }
      if (loadedKatex) {
        const katex = loadedKatex;
        cancelTask = enqueueMathTask(() => runTexWith(katex));
        return;
      }
      void loadKatex()
        .then((katex) => {
          if (!active) return;
          cancelTask = enqueueMathTask(() => runTexWith(katex));
        })
        .catch(() => {
          if (!active) return;
          containerRef.current?.replaceChildren();
          setTexState({ key: renderKey, status: "failed" });
        });
    };

    if (shouldRenderMathEagerly(formulaRef.current)) {
      if (typeof IntersectionObserver === "undefined") {
        if (format === "mathml") {
          runMathMl();
        } else {
          void loadKatex()
            .then((katex) => runTexWith(katex))
            .catch(() => {
              if (!active) return;
              containerRef.current?.replaceChildren();
              setTexState({ key: renderKey, status: "failed" });
            });
        }
      } else {
        activate();
      }
    } else if (formulaRef.current) {
      cancelVisibility = observeMathVisibility(formulaRef.current, activate);
    }

    return () => {
      active = false;
      cancelVisibility?.();
      cancelTask?.();
    };
  }, [display, format, renderKey, value]);

  useEffect(() => {
    setHasOverflow(false);
    if (!display || !contentIsRendered) return;
    const formula = formulaRef.current;
    if (!formula) return;
    let active = true;

    const setOverflow = (overflowing: boolean) => {
      if (!active) return;
      setHasOverflow((current) =>
        current === overflowing ? current : overflowing,
      );
    };
    const unobserve = observeFormulaOverflow(formula, setOverflow);

    return () => {
      active = false;
      unobserve();
    };
  }, [contentIsRendered, display, renderKey]);

  return (
    <Element
      aria-label={label ?? (display ? "Display formula" : "Inline formula")}
      className={
        display
          ? "reader-math reader-math-display"
          : "reader-math reader-math-inline"
      }
      data-reader-math={display ? "display" : "inline"}
      data-reader-math-format={format}
      data-reader-math-enhancement={
        format !== "tex"
          ? undefined
          : value.length > MAX_MATH_CHARACTERS
            ? "skipped"
            : texIsSettled
              ? "settled"
              : "pending"
      }
      data-reader-math-overflow={
        display && contentIsRendered ? String(hasOverflow) : undefined
      }
      data-reader-math-status={contentIsRendered ? "rendered" : "source"}
      ref={(element) => {
        formulaRef.current = element;
      }}
      role="math"
      tabIndex={display && hasOverflow ? 0 : undefined}
    >
      {format === "mathml" ? (
        (currentMathMl ?? <code className="reader-math-source">{value}</code>)
      ) : (
        <>
          {texIsRendered ? null : (
            <code className="reader-math-source">{value}</code>
          )}
          {value.length <= MAX_MATH_CHARACTERS ? (
            <span
              className="reader-math-render-host"
              key={renderKey}
              ref={(element) => {
                containerRef.current = element;
              }}
            />
          ) : null}
        </>
      )}
    </Element>
  );
});
