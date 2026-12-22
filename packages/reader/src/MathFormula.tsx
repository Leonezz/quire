import {
  createElement,
  memo,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

const MAX_MATH_CHARACTERS = 10_000;
// Ignore subpixel rounding, but allow scrolling even for a short clipped suffix.
const MATH_OVERFLOW_TOLERANCE_PX = 1;

let katexLoaderPromise: Promise<typeof import("katex")["default"]> | undefined;

function loadKatex() {
  if (!katexLoaderPromise) {
    katexLoaderPromise = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css"),
    ])
      .then(([module]) => module.default)
      .catch((error: unknown) => {
        katexLoaderPromise = undefined;
        throw error;
      });
  }
  return katexLoaderPromise;
}

type FormulaOverflowTarget = {
  element: HTMLElement;
  setOverflow: (overflowing: boolean) => void;
};

const allFormulaTargets = new Set<FormulaOverflowTarget>();
let windowResizeAttached = false;
const elementFormulaTargets = new Map<Element, Set<FormulaOverflowTarget>>();
let sharedFormulaResizeObserver: ResizeObserver | undefined;
const pendingResizeTargets = new Set<FormulaOverflowTarget>();
let pendingResizeFrame: number | undefined;

function measureFormulaBatch(targets: Iterable<FormulaOverflowTarget>) {
  // Pass 1: read layout dimensions for all targets together to avoid layout thrashing.
  const updates: Array<{ target: FormulaOverflowTarget; overflowing: boolean }> = [];
  for (const target of targets) {
    if (!target.element.isConnected) continue;
    updates.push({
      target,
      overflowing:
        target.element.scrollWidth >
        target.element.clientWidth + MATH_OVERFLOW_TOLERANCE_PX,
    });
  }
  // Pass 2: apply all state updates after reads complete.
  for (const { target, overflowing } of updates) {
    target.setOverflow(overflowing);
  }
}

function handleSharedWindowResize() {
  measureFormulaBatch(allFormulaTargets);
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

function observeFormulaOverflow(
  element: HTMLElement,
  setOverflow: (overflowing: boolean) => void,
): () => void {
  const target: FormulaOverflowTarget = { element, setOverflow };
  allFormulaTargets.add(target);

  if (typeof ResizeObserver !== "undefined") {
    sharedFormulaResizeObserver ??= new ResizeObserver((entries) => {
      const due = new Set<FormulaOverflowTarget>();
      for (const entry of entries) {
        const listeners = elementFormulaTargets.get(entry.target);
        if (listeners) for (const listener of listeners) due.add(listener);
      }
      if (due.size > 0) scheduleFormulaBatch(due);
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
  const [renderedTexKey, setRenderedTexKey] = useState<string>();
  const [settledTexKey, setSettledTexKey] = useState<string>();
  const Element = display ? "div" : "span";
  const currentMathMl = mathMl?.key === renderKey ? mathMl.node : undefined;
  const texIsRendered = renderedTexKey === renderKey;
  const contentIsRendered = Boolean(currentMathMl || texIsRendered);
  const [hasOverflow, setHasOverflow] = useState(false);

  useEffect(() => {
    setMathMl(undefined);
    setRenderedTexKey(undefined);
    setSettledTexKey(undefined);
    if (value.length > MAX_MATH_CHARACTERS) return;
    if (format === "mathml") {
      const parsed = parseMathMl(value);
      if (parsed) setMathMl({ key: renderKey, node: parsed });
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    let active = true;

    void loadKatex()
      .then((katex) => {
        if (!active || containerRef.current !== container) return;
        katex.render(texSourceForKatex(value), container, {
          displayMode: display,
          maxExpand: 1_000,
          maxSize: 50,
          output: "htmlAndMathml",
          strict: "ignore",
          throwOnError: true,
          trust: false,
        });
        setRenderedTexKey(renderKey);
        setSettledTexKey(renderKey);
      })
      .catch(() => {
        if (!active || containerRef.current !== container) return;
        container.replaceChildren();
        setSettledTexKey(renderKey);
      });

    return () => {
      active = false;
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
    const measure = () => {
      if (!active) return;
      setOverflow(
        formula.scrollWidth > formula.clientWidth + MATH_OVERFLOW_TOLERANCE_PX,
      );
    };

    measure();
    queueMicrotask(measure);
    const unobserve = observeFormulaOverflow(formula, setOverflow);
    void document.fonts?.ready.then(measure);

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
            : settledTexKey === renderKey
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
