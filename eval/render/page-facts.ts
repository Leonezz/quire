// Raw DOM facts about the rendered article, collected in the page (page.evaluate(collectPageFacts)).
// The function is serialized into the browser, so it must stay self-contained: no imports, no
// module-level helpers. Turning the facts into RenderMetrics happens in Node (./metrics), where it is
// unit-tested without a browser.

export interface OverflowCandidate {
  /** Short CSS-ish path from the article root, e.g. `div.reader-document > table.reader-document-table`. */
  path: string;
  /** Index of the nearest ancestor that is also a candidate, or -1. */
  parent: number;
  width: number;
  /** Border box extends past the article column's right edge. */
  exceeds: boolean;
  overflowX: string;
  scrollWidth: number;
  clientWidth: number;
  /** An ancestor inside the article has overflow-x other than visible (it scrolls or clips this box). */
  insideClipper: boolean;
}

export interface HeadingFact {
  text: string;
  level: number;
  /** Inside the document body (.reader-document), not the harness's own title block. */
  inBody: boolean;
  /** Heading explicitly bound to the document title. */
  title: boolean;
  hasMedia: boolean;
}

export interface PageFacts {
  found: boolean;
  operations: string[];
  /** Article box in page coordinates (scroll offsets added). */
  box: { left: number; top: number; width: number; height: number };
  /** The document scrolls (tiles can be clipped from the page); false when the article sits in an inner scroller. */
  documentScrolls: boolean;
  documentHeight: number;
  text: string;
  /** Visible prose text, grouped by block, without code, math or hidden nodes. */
  prose: string[];
  /**
   * Visible images and explicit deferred slots inside a closed disclosure.
   * A deferred slot has no geometry, decoded pixels or network result yet.
   * `original` is the URL before the capture's proxy, "" when unknown.
   */
  images: (Omit<import("./images").RenderedImageFact, "tile"> & { src: string; label: string; top: number })[];
  /** Absolute hrefs of the article's links and srcs of its media (video, audio, iframe, source, embed, object), for matching embeds. */
  links: string[];
  internalLinks: { total: number; missing: string[] };
  media: string[];
  overflow: OverflowCandidate[];
  /** Reader math elements: their status and whether they hold an error node. */
  math: { status: string; error: boolean }[];
  /** KaTeX/Temml/MathML error nodes outside reader math elements. */
  strayMathErrors: number;
  headings: HeadingFact[];
  counts: { codeBlocks: number; tables: number; figures: number; lists: number; footnotes: number };
  /** Every list with items: whether its items draw a marker (list-item display and a list style or image). */
  lists: { marked: boolean; items: number }[];
  /** Every table: its body cells (td) and how many hold no text and no image/icon. */
  tables: { empty: number; cells: number; rows: number; cols: number; head: string; top: number }[];
  /** Every top-level <pre> (as counts.codeBlocks selects them), in document order: its visible text and page y. */
  code: { text: string; top: number }[];
}

export type PlanLink = { op: string; url: string } | { op: string; target: string; label: string };

/** Check controls against the mounted DOM. A folded target is still reachable by jump. */
export function planLinkFacts(operations: readonly string[], controls: readonly PlanLink[]) {
  const mounted = new Set(operations);
  const links: string[] = [];
  const internalLinks = { total: 0, missing: [] as string[] };
  for (const control of controls) {
    if (!mounted.has(control.op)) continue;
    if ("url" in control) links.push(control.url);
    else {
      internalLinks.total++;
      if (!mounted.has(control.target)) internalLinks.missing.push(control.label);
    }
  }
  return { links, internalLinks };
}

export interface FactSelectors {
  /** The harness's article root: what the tiles cover. */
  root: string;
  /** The reading column inside it: what overflow is measured against and what the text comes from. */
  column: string;
}

export function collectPageFacts(selectors: FactSelectors): PageFacts {
  const empty: PageFacts = {
    found: false, operations: [], box: { left: 0, top: 0, width: 0, height: 0 }, documentScrolls: true, documentHeight: 0, text: "", prose: [],
    images: [], links: [], internalLinks: { total: 0, missing: [] }, media: [], overflow: [], math: [], strayMathErrors: 0, headings: [], counts: { codeBlocks: 0, tables: 0, figures: 0, lists: 0, footnotes: 0 }, lists: [], tables: [], code: [],
  };
  const root = document.querySelector<HTMLElement>(selectors.root);
  if (!root) return empty;
  const article = root.querySelector<HTMLElement>(selectors.column) ?? root;
  const rect = root.getBoundingClientRect();
  const columnRight = article.getBoundingClientRect().right;
  const scroller = document.scrollingElement ?? document.documentElement;
  const box = { left: rect.left + window.scrollX, top: rect.top + window.scrollY, width: rect.width, height: Math.max(rect.height, root.scrollHeight) };

  const step = (element: Element) => {
    const tag = element.tagName.toLowerCase();
    if (element.id) return `${tag}#${element.id}`;
    const cls = Array.from(element.classList).find((name) => !name.startsWith("css-"));
    return cls ? `${tag}.${cls}` : tag;
  };
  const pathOf = (element: Element) => {
    const parts: string[] = [];
    for (let node: Element | null = element; node && node !== article && parts.length < 4; node = node.parentElement) parts.unshift(step(node));
    return parts.join(" > ");
  };

  const overflow: OverflowCandidate[] = [];
  const candidateIndex = new Map<Element, number>();
  for (const element of Array.from(article.querySelectorAll("*"))) {
    const bounds = element.getBoundingClientRect();
    if (bounds.width === 0 && bounds.height === 0) continue;
    const style = getComputedStyle(element);
    const exceeds = bounds.right > columnRight + 1;
    // A 1px box is the visually-hidden pattern (KaTeX's MathML copy, sr-only text), not clipped content.
    const visuallyHidden = element.clientWidth <= 1 || element.clientHeight <= 1;
    const contentOverflow = style.overflowX !== "visible" && !visuallyHidden && element.scrollWidth > element.clientWidth + 2;
    if (!exceeds && !contentOverflow) continue;
    let parent = -1;
    let insideClipper = false;
    for (let node = element.parentElement; node && node !== article; node = node.parentElement) {
      if (parent < 0 && candidateIndex.has(node)) parent = candidateIndex.get(node) as number;
      if (getComputedStyle(node).overflowX !== "visible") insideClipper = true;
    }
    candidateIndex.set(element, overflow.length);
    overflow.push({ path: pathOf(element), parent, width: Math.round(bounds.width), exceeds, overflowX: style.overflowX, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, insideClipper });
    if (overflow.length >= 2000) break;
  }

  const skip = "pre, code, kbd, samp, script, style, noscript, textarea, template, svg, math, button, .katex, .reader-math, [data-reader-image], [aria-hidden='true']";
  const blocks = new Map<Element, string[]>();
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || !node.nodeValue || !node.nodeValue.trim()) continue;
    if (parent.closest(skip)) continue;
    if (!parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const block = parent.closest("p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote, figcaption, dd, dt, caption, div, section, article") ?? article;
    const parts = blocks.get(block) ?? [];
    parts.push(node.nodeValue);
    blocks.set(block, parts);
  }
  const prose = Array.from(blocks.values(), (parts) => parts.join("").replace(/\s+/g, " ").trim()).filter(Boolean);

  // Filled by the capture's init script (capture.mjs): blob: URL → the src the harness asked the proxy for.
  const blobSources = (window as unknown as { __renderImageSources?: Map<string, string> }).__renderImageSources;
  const realSrc = (src: string) => (src && !src.startsWith("blob:") ? src : "");
  const operations = Array.from(article.querySelectorAll("[data-reader-op]"), (element) => element.getAttribute("data-reader-op")!);
  const visible = (element: Element) => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const images: PageFacts["images"] = [];
  for (const element of Array.from(article.querySelectorAll("img, [data-reader-image]:not(img)"))) {
    const op = element.getAttribute("data-reader-op") ?? undefined;
    const folded = !!op && element.getAttribute("data-reader-image") === "deferred" &&
      !!element.closest("details:not([open])") && !visible(element);
    if (!folded && !visible(element)) continue;
    const control = element.closest('a[role="link"], a[href], button');
    const caption = (element.closest("figure")?.querySelector("figcaption") as HTMLElement | null)?.innerText ?? "";
    const rect = element.getBoundingClientRect();
    const top = rect.top + window.scrollY;
    const location = {
      ...(op ? { op } : {}), caption, top,
      ...(control ? { control: control.getAttribute("aria-label") ?? "" } : {}),
      ...(folded ? { folded: true } : { box: {
        left: Math.round(rect.left + window.scrollX), top: Math.round(top),
        width: Math.round(rect.width), height: Math.round(rect.height),
      } }),
    };
    if (element instanceof HTMLImageElement) {
      const src = element.currentSrc || element.src || element.getAttribute("src") || "";
      images.push({ ...location, src, broken: !element.complete || element.naturalWidth === 0,
        label: element.alt || element.title || "", original: blobSources?.get(src) ?? realSrc(src), alt: element.alt });
      continue;
    }
    const alt = element.getAttribute("aria-label") || element.firstChild?.textContent?.trim() || "";
    const label = element.getAttribute("title") || alt;
    const fallback = control && element.getAttribute("data-plan-failure") === "label" && alt;
    images.push({ ...location, src: "", broken: !folded, label, original: "", alt, ...(fallback ? { labelFallback: true } : {}) });
  }
  const links = Array.from(article.querySelectorAll<HTMLAnchorElement>("a[href]:not([data-reader-op])"), (link) => link.href).filter(Boolean);
  const fragments = Array.from(article.querySelectorAll<HTMLAnchorElement>('a[href^="#"]:not([data-reader-op])'));
  const targets = new Set(Array.from(article.querySelectorAll("[id], a[name]")).flatMap((el) => [el.id, el.getAttribute("name")]));
  const missing = fragments.flatMap((link) => {
    const id = link.getAttribute("href")!.slice(1);
    if (id && targets.has(id)) return [];
    try { if (id && targets.has(decodeURIComponent(id))) return []; } catch { /* malformed fragment */ }
    return [(link.textContent?.trim() || link.getAttribute("aria-label") || `#${id}`).slice(0, 80)];
  });
  const media = Array.from(article.querySelectorAll("video, audio, iframe, source, embed, object"), (element) => element.getAttribute("src") || element.getAttribute("data") || "")
    .flatMap((src) => { try { return src ? [new URL(src, document.baseURI).href] : []; } catch { return []; } }); // an unparsable src names nothing to match
  const errorSelector = ".katex-error, merror, .temml-error";
  const mathElements = Array.from(article.querySelectorAll("[data-reader-math]"));
  const math = mathElements.map((element) => ({ status: element.getAttribute("data-reader-math-status") ?? "", error: element.querySelector(errorSelector) !== null }));
  const strayMathErrors = Array.from(article.querySelectorAll(errorSelector)).filter((element) => !element.closest("[data-reader-math]")).length;
  const headings = Array.from(article.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6, [role='heading'][aria-level]")).filter(visible).map((heading) => ({
    text: heading.innerText.replace(/\s+/g, " ").trim(), level: Number(heading.getAttribute("aria-level") ?? heading.tagName.slice(1)),
    inBody: heading.closest("[data-reader-plan]") !== null, title: heading.dataset.planStyle === "title", hasMedia: heading.querySelector("img, svg, picture, video") !== null,
  }));
  const count = (query: string) => Array.from(article.querySelectorAll(query)).filter(visible).length;
  const lists = Array.from(article.querySelectorAll<HTMLElement>("ul, ol")).flatMap((list) => {
    const items = Array.from(list.children).filter((child): child is HTMLElement => child instanceof HTMLElement && child.tagName === "LI");
    const first = items[0];
    if (!first || list.getBoundingClientRect().height === 0) return [];
    const style = getComputedStyle(first);
    return [{ marked: style.display === "list-item" && (style.listStyleType !== "none" || style.listStyleImage !== "none"), items: items.length }];
  });
  const tables = Array.from(article.querySelectorAll("table")).filter(visible).map((table) => {
    const rows = Array.from(table.rows);
    const cells = rows.flatMap((row) => Array.from(row.cells).filter((cell) => cell.tagName === "TD"));
    const empty = cells.filter((cell) => (cell.textContent ?? "").trim() === "" && cell.querySelector("img, svg, picture, input, [role='img'], [data-reader-image]") === null).length;
    const cols = rows.reduce((most, row) => Math.max(most, Array.from(row.cells).reduce((total, cell) => total + cell.colSpan, 0)), 0);
    const head = rows[0] ? Array.from(rows[0].querySelectorAll(":scope > td, :scope > th"), (cell) => (cell as HTMLElement).innerText.replace(/\s+/g, " ").trim()).join(" | ") : "";
    return { empty, cells: cells.length, rows: rows.length, cols, head, top: table.getBoundingClientRect().top + window.scrollY };
  });
  const code = Array.from(article.querySelectorAll<HTMLElement>("pre:not(pre pre)")).filter(visible).map((pre) => ({ text: pre.innerText, top: pre.getBoundingClientRect().top + window.scrollY }));
  return {
    found: true, operations, box, documentScrolls: scroller.scrollHeight >= box.top + box.height - 1, documentHeight: scroller.scrollHeight,
    text: article.innerText, prose, images, links, internalLinks: { total: fragments.length, missing }, media, overflow, math, strayMathErrors, headings,
    counts: { codeBlocks: code.length, tables: tables.length, figures: count("figure"), lists: count("ul, ol"), footnotes: count("[data-plan-style='footnote']") },
    lists, tables, code,
  };
}
