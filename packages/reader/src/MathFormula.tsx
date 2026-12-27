import {
  type CSSProperties,
  createElement,
  memo,
  type ReactNode,
  type RefCallback,
  useEffect,
  useRef,
  useState,
} from "react";

const MAX_MATH_CHARACTERS = 10_000;
const MAX_KATEX_CACHE_ENTRIES = 2_048;
const MAX_KATEX_CACHE_UNITS = 4_000_000;
let katexCacheUnits = 0;
const MATH_FRAME_BUDGET_MS = 10;
const FORMULA_RESIZE_DEBOUNCE_MS = 100;
const RENDER_ROOT_MARGIN = "900px 600px";
const EVICT_ROOT_MARGIN = "2400px 1200px";
const MAX_EVICTIONS_PER_FRAME = 64;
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

function katexCacheKey(value: string, display: boolean): string {
  return `${display ? "1" : "0"}\0${value}`;
}

function getCachedKatexHtml(
  value: string,
  display: boolean,
): string | undefined {
  const key = katexCacheKey(value, display);
  const cached = katexHtmlCache.get(key);
  if (cached !== undefined) {
    katexHtmlCache.delete(key);
    katexHtmlCache.set(key, cached);
    return cached;
  }
  return undefined;
}

function renderKatexHtml(
  katex: typeof import("katex")["default"],
  value: string,
  display: boolean,
): string {
  const cached = getCachedKatexHtml(value, display);
  if (cached !== undefined) return cached;
  const key = katexCacheKey(value, display);
  const html = katex.renderToString(value, {
    displayMode: display,
    maxExpand: 1_000,
    maxSize: 50,
    output: "htmlAndMathml",
    strict: "ignore",
    throwOnError: true,
    trust: false,
  });
  const units = key.length + html.length;
  if (units > MAX_KATEX_CACHE_UNITS) return html;
  katexHtmlCache.set(key, html);
  katexCacheUnits += units;
  while (katexHtmlCache.size > MAX_KATEX_CACHE_ENTRIES || katexCacheUnits > MAX_KATEX_CACHE_UNITS) {
    const oldest = katexHtmlCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    katexCacheUnits -= oldest.length + katexHtmlCache.get(oldest)!.length;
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

type FormulaSize = Readonly<{ width: number; height: number }>;

function positiveSizeFromRect(
  rect: { width: number; height: number } | null | undefined,
): FormulaSize | undefined {
  if (!rect) return undefined;
  const { width, height } = rect;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return {
    width: Number(width.toFixed(2)),
    height: Number(height.toFixed(2)),
  };
}

function rangeIntersectsElement(
  range: AbstractRange,
  element: Element,
): boolean {
  try {
    if (
      element.contains(range.startContainer) ||
      element.contains(range.endContainer)
    ) {
      return true;
    }
    if (typeof (range as Range).intersectsNode === "function") {
      return (range as Range).intersectsNode(element);
    }
    if (typeof element.ownerDocument.createRange === "function") {
      const live = element.ownerDocument.createRange();
      live.setStart(range.startContainer, range.startOffset);
      live.setEnd(range.endContainer, range.endOffset);
      if (typeof live.intersectsNode === "function") {
        return live.intersectsNode(element);
      }
    }
    const startPos = element.compareDocumentPosition(range.startContainer);
    const endPos = element.compareDocumentPosition(range.endContainer);
    const startsBeforeOrInside = Boolean(
      startPos === 0 ||
        startPos &
          (Node.DOCUMENT_POSITION_PRECEDING |
            Node.DOCUMENT_POSITION_CONTAINED_BY),
    );
    const endsAfterOrInside = Boolean(
      endPos === 0 ||
        endPos &
          (Node.DOCUMENT_POSITION_FOLLOWING |
            Node.DOCUMENT_POSITION_CONTAINED_BY),
    );
    return startsBeforeOrInside && endsAfterOrInside;
  } catch {
    return false;
  }
}

type HighlightRegistryIterable = {
  [Symbol.iterator]?: () => Iterator<[string, unknown]>;
};

function collectProtectedRanges(doc: Document): AbstractRange[] {
  const ranges: AbstractRange[] = [];
  const view = doc.defaultView as
    | (Window & { CSS?: { highlights?: HighlightRegistryIterable } })
    | null;
  const selection = view?.getSelection?.();
  if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      ranges.push(selection.getRangeAt(i));
    }
  }
  const highlights = view?.CSS?.highlights;
  if (highlights && typeof highlights[Symbol.iterator] === "function") {
    try {
      for (const [name, highlight] of highlights as Iterable<
        [string, unknown]
      >) {
        // Search excludes both rendered and evicted math and splits segments at math boundaries.
        if (name === "read-find" || name === "read-find-current") continue;
        if (
          highlight &&
          typeof (highlight as Iterable<AbstractRange>)[Symbol.iterator] ===
            "function"
        ) {
          for (const range of highlight as Iterable<AbstractRange>) {
            ranges.push(range);
          }
        }
      }
    } catch {
      // Ignore unsupported or mocked highlight registries.
    }
  }
  return ranges;
}

function isFormulaProtected(
  element: Element,
  protectedRanges: readonly AbstractRange[],
): boolean {
  if (element.ownerDocument.documentElement.hasAttribute("data-render")) {
    return true;
  }
  const activeElement = element.ownerDocument.activeElement;
  if (
    activeElement &&
    (element === activeElement || element.contains(activeElement))
  ) {
    return true;
  }
  for (const range of protectedRanges) {
    if (rangeIntersectsElement(range, element)) return true;
  }
  return false;
}

type EvictionEntry = {
  element: Element;
  getMeasuredSize: () => FormulaSize | undefined;
  onMeasure: (size: FormulaSize) => void;
  onEvict: (size: FormulaSize | undefined) => void;
};

const mathEvictionObservers = new Map<
  Element | null,
  { observer: IntersectionObserver; entries: Map<Element, EvictionEntry> }
>();
const pendingEvictions = new Set<EvictionEntry>();
let evictionFlushFrame: number | undefined;

function flushMathEvictions() {
  evictionFlushFrame = undefined;
  const batch: EvictionEntry[] = [];
  for (const entry of pendingEvictions) {
    pendingEvictions.delete(entry);
    batch.push(entry);
    if (batch.length >= MAX_EVICTIONS_PER_FRAME) break;
  }
  if (pendingEvictions.size > 0 && typeof window !== "undefined") {
    evictionFlushFrame = window.requestAnimationFrame(flushMathEvictions);
  }

  // Pass 1: read protected ranges and fallback dimensions before any DOM writes.
  const protectedByDoc = new Map<Document, AbstractRange[]>();
  const approved: Array<{
    entry: EvictionEntry;
    size: FormulaSize | undefined;
  }> = [];
  for (const entry of batch) {
    if (!entry.element.isConnected) continue;
    const doc = entry.element.ownerDocument;
    let protectedRanges = protectedByDoc.get(doc);
    if (!protectedRanges) {
      protectedRanges = collectProtectedRanges(doc);
      protectedByDoc.set(doc, protectedRanges);
    }
    if (isFormulaProtected(entry.element, protectedRanges)) continue;
    let size = entry.getMeasuredSize();
    if (!size) {
      size = positiveSizeFromRect(entry.element.getBoundingClientRect());
    }
    approved.push({ entry, size });
  }

  // Pass 2: apply all evictions together after reads complete.
  for (const { entry, size } of approved) {
    entry.onEvict(size);
  }
}

function enqueueMathEviction(entry: EvictionEntry) {
  pendingEvictions.add(entry);
  if (
    evictionFlushFrame === undefined &&
    typeof window !== "undefined" &&
    typeof window.requestAnimationFrame === "function"
  ) {
    evictionFlushFrame = window.requestAnimationFrame(flushMathEvictions);
  }
}

function observeMathEviction(
  element: Element,
  handlers: Omit<EvictionEntry, "element">,
): () => void {
  const scrollRoot = element.closest(".reader-viewport");
  let observerEntry = mathEvictionObservers.get(scrollRoot);
  if (!observerEntry) {
    const entries = new Map<Element, EvictionEntry>();
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          const entry = entries.get(record.target);
          if (!entry) continue;
          const size = positiveSizeFromRect(record.boundingClientRect);
          if (size) entry.onMeasure(size);
          if (record.isIntersecting) {
            pendingEvictions.delete(entry);
          } else {
            enqueueMathEviction(entry);
          }
        }
      },
      { root: scrollRoot, rootMargin: EVICT_ROOT_MARGIN },
    );
    observerEntry = { observer, entries };
    mathEvictionObservers.set(scrollRoot, observerEntry);
  }
  const activeObserverEntry = observerEntry;
  const entry: EvictionEntry = { element, ...handlers };
  activeObserverEntry.entries.set(element, entry);
  activeObserverEntry.observer.observe(element);
  return () => {
    pendingEvictions.delete(entry);
    if (
      pendingEvictions.size === 0 &&
      evictionFlushFrame !== undefined &&
      typeof window !== "undefined" &&
      typeof window.cancelAnimationFrame === "function"
    ) {
      window.cancelAnimationFrame(evictionFlushFrame);
      evictionFlushFrame = undefined;
    }
    activeObserverEntry.entries.delete(element);
    activeObserverEntry.observer.unobserve(element);
    if (activeObserverEntry.entries.size === 0) {
      activeObserverEntry.observer.disconnect();
      if (mathEvictionObservers.get(scrollRoot) === activeObserverEntry) {
        mathEvictionObservers.delete(scrollRoot);
      }
    }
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
      { root: scrollRoot, rootMargin: RENDER_ROOT_MARGIN },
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

// WebKit can underestimate the intrinsic width of a MathML accent and clip
// its subscript. Size the scrollport from the unshrunk math box, leaving the
// column's max-width in charge of genuinely wide formulas.
let inlineMathResizeObserver: ResizeObserver | undefined;
function observeInlineMathWidth(formula: HTMLElement) {
  const math = formula.firstElementChild;
  if (!math || typeof ResizeObserver === "undefined") return;
  inlineMathResizeObserver ??= new ResizeObserver((entries) => {
    for (const entry of entries) {
      const host = entry.target.parentElement;
      const width = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
      if (host && width > 0) host.style.width = `${width}px`;
    }
  });
  inlineMathResizeObserver.observe(math);
  return () => {
    inlineMathResizeObserver?.unobserve(math);
    formula.style.removeProperty("width");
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

function mathMlReactNode(node: Node, key: string, depth = 0): ReactNode | undefined {
  if (depth > 128) return undefined;
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType !== Node.ELEMENT_NODE) return undefined;
  const element = node as Element;
  const tagName = element.localName.toLowerCase();
  if (!MATHML_ELEMENTS.has(tagName)) return undefined;

  const attributes: Record<string, string | RefCallback<Element>> = { key };
  for (const attribute of Array.from(element.attributes)) {
    const name = attribute.localName.toLowerCase();
    if (!MATHML_ATTRIBUTES.has(name)) continue;
    // MathML is case-sensitive. React validates rowspan as an HTML prop but
    // writes rowSpan literally in the MathML namespace, breaking the span.
    if (name === "rowspan") {
      const value = attribute.value;
      attributes.ref = (cell) => {
        if (!cell) return;
        cell.setAttribute("rowspan", value);
        return () => cell.removeAttribute("rowspan");
      };
      continue;
    }
    attributes[name] = attribute.value;
  }
  const children: ReactNode[] = [];
  for (const [index, child] of Array.from(element.childNodes).entries()) {
    const rendered = mathMlReactNode(child, `${key}-${index}`, depth + 1);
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
  failure,
  format,
  label,
  value,
}: {
  display: boolean;
  failure?: string;
  format: "mathml" | "tex";
  label: string | null;
  value: string;
}) {
  const containerRef = useRef<HTMLElement | null>(null);
  const formulaRef = useRef<HTMLElement | null>(null);
  const renderKey = `${format}:${display ? "display" : "inline"}:${value}`;
  const [mathMl, setMathMl] = useState<
    | { key: string; status: "rendered"; node: ReactNode }
    | { key: string; status: "failed" }
    | { key: string; status: "evicted"; size?: FormulaSize }
    | undefined
  >();
  const [texState, setTexState] = useState<
    | { key: string; status: "rendered" | "failed" }
    | { key: string; status: "evicted"; size?: FormulaSize }
    | undefined
  >();
  const Element = display ? "div" : "span";
  const currentMathMl =
    mathMl?.key === renderKey && mathMl.status === "rendered"
      ? mathMl.node
      : undefined;
  const mathMlIsEvicted =
    mathMl?.key === renderKey && mathMl.status === "evicted";
  const texIsRendered =
    texState?.key === renderKey && texState.status === "rendered";
  const texIsEvicted =
    texState?.key === renderKey && texState.status === "evicted";
  const result = format === "tex" ? texState : mathMl;
  const settled = result?.key === renderKey;
  const failed = value.length > MAX_MATH_CHARACTERS || (settled && result.status === "failed");
  const contentIsRendered = Boolean(currentMathMl || texIsRendered);
  const contentIsEvicted = Boolean(mathMlIsEvicted || texIsEvicted);
  const evictedSize = mathMlIsEvicted
    ? mathMl?.size
    : texIsEvicted
      ? texState?.size
      : undefined;
  const [hasOverflow, setHasOverflow] = useState(false);

  useEffect(() => {
    setMathMl(undefined);
    setTexState(undefined);
    if (value.length > MAX_MATH_CHARACTERS) return;
    let active = true;
    let cancelVisibility: (() => void) | undefined;
    let cancelEviction: (() => void) | undefined;
    let cancelTask: (() => void) | undefined;
    let measuredSize: FormulaSize | undefined;
    const eager = shouldRenderMathEagerly(formulaRef.current);

    const stopVisibility = () => {
      cancelVisibility?.();
      cancelVisibility = undefined;
    };

    const stopEviction = () => {
      cancelEviction?.();
      cancelEviction = undefined;
    };

    const startVisibility = () => {
      if (!active || eager || !formulaRef.current || cancelVisibility) return;
      cancelVisibility = observeMathVisibility(formulaRef.current, activate);
    };

    const startEviction = () => {
      if (!active || eager || !formulaRef.current || cancelEviction) return;
      cancelEviction = observeMathEviction(formulaRef.current, {
        getMeasuredSize: () => measuredSize,
        onMeasure: (size) => {
          measuredSize = size;
        },
        onEvict: (size) => {
          if (!active) return;
          if (size) measuredSize = size;
          stopEviction();
          cancelTask?.();
          cancelTask = undefined;
          if (format === "tex") {
            containerRef.current?.replaceChildren();
            setTexState({
              key: renderKey,
              status: "evicted",
              ...(measuredSize ? { size: measuredSize } : {}),
            });
          } else {
            setMathMl({
              key: renderKey,
              status: "evicted",
              ...(measuredSize ? { size: measuredSize } : {}),
            });
          }
          startVisibility();
        },
      });
    };

    const runMathMl = () => {
      cancelTask = undefined;
      if (!active) return;
      const parsed = parseMathMl(value);
      if (parsed) {
        setMathMl({ key: renderKey, status: "rendered", node: parsed });
        startEviction();
      } else {
        setMathMl({ key: renderKey, status: "failed" });
      }
    };

    const applyTexHtml = (html: string) => {
      cancelTask = undefined;
      const container = containerRef.current;
      if (!active || !container) return;
      container.innerHTML = html;
      setTexState({ key: renderKey, status: "rendered" });
      startEviction();
    };

    const runTexWith = (katex: typeof import("katex")["default"]) => {
      cancelTask = undefined;
      const container = containerRef.current;
      if (!active || !container) return;
      try {
        applyTexHtml(renderKatexHtml(katex, value, display));
      } catch {
        container.replaceChildren();
        setTexState({ key: renderKey, status: "failed" });
      }
    };

    const activate = () => {
      if (!active) return;
      stopVisibility();
      if (format === "mathml") {
        cancelTask = enqueueMathTask(runMathMl);
        return;
      }
      const cachedHtml = getCachedKatexHtml(value, display);
      if (cachedHtml !== undefined) {
        cancelTask = enqueueMathTask(() => applyTexHtml(cachedHtml));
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

    if (eager) {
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
      startVisibility();
    }

    return () => {
      active = false;
      stopVisibility();
      stopEviction();
      cancelTask?.();
    };
  }, [display, format, renderKey, value]);

  useEffect(() => {
    setHasOverflow(false);
    if (!contentIsRendered) return;
    const formula = formulaRef.current;
    if (!formula) return;
    if (!display) {
      if (format === "mathml") return observeInlineMathWidth(formula);
      return;
    }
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
  }, [contentIsRendered, display, format, renderKey]);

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
      data-reader-math-enhancement={value.length > MAX_MATH_CHARACTERS ? "skipped" : settled ? "settled" : "pending"}
      data-plan-failure={failed ? "placeholder" : undefined}
      data-reader-math-overflow={
        display && contentIsRendered ? String(hasOverflow) : undefined
      }
      data-reader-math-status={
        contentIsRendered
          ? "rendered"
          : contentIsEvicted
            ? "evicted"
            : "source"
      }
      ref={(element) => {
        formulaRef.current = element;
      }}
      role="math"
      style={
        contentIsEvicted && evictedSize
          ? ({
              "--reader-math-evicted-w": `${evictedSize.width}px`,
              "--reader-math-evicted-h": `${evictedSize.height}px`,
            } as CSSProperties)
          : undefined
      }
      tabIndex={display && contentIsRendered && hasOverflow ? 0 : undefined}
    >
      {!contentIsRendered && !contentIsEvicted ? (
        <code className="reader-math-source">{failed ? failure ?? value : label ?? value}</code>
      ) : null}
      {format === "mathml" ? currentMathMl : value.length <= MAX_MATH_CHARACTERS ? (
        <span
          className="reader-math-render-host"
          key={renderKey}
          ref={(element) => {
            containerRef.current = element;
          }}
        />
      ) : null}
    </Element>
  );
});
