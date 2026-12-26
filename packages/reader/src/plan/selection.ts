import { findPlanTarget, surfaceOf } from "./targets";

/** Half-open UTF-16 offsets. Ownership, revision and source offsets belong to the host. */
export interface PlanTextRange { op: string; start: number; end: number }
interface Point { node: Text; offset: number }

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function textOf(surface: HTMLElement, op: string): Text | undefined {
  const element = findPlanTarget(surface, op);
  if (!element?.hasAttribute("data-plan-text") || element.childNodes.length !== 1) return;
  const node = element.firstChild;
  if (node?.nodeType === Node.TEXT_NODE) return node as Text;
}

function operationOf(surface: HTMLElement, node: Text, includeClosed = false) {
  const op = node.parentElement?.dataset.readerOp;
  if (!op || textOf(surface, op) !== node) return;
  if (includeClosed) return op;
  // A native range can span the invisible descendants of a closed disclosure.
  for (let parent: HTMLElement | null = node.parentElement; parent && parent !== surface; parent = parent.parentElement) {
    if (parent.localName === "details" && !parent.hasAttribute("open") &&
        !parent.querySelector(":scope > summary")?.contains(node)) return;
  }
  return op;
}

// Browsers can put either selection endpoint inside a grapheme, including a
// joined emoji split across rich inline leaves. Segment the enclosing text
// flow as a whole so previous regional indicators and joiners are accounted for.
const textFlow = "p,pre,li,th,td,dt,dd,summary,figcaption,h1,h2,h3,h4,h5,h6";
function edge(surface: HTMLElement, point: Point, end: boolean, includeClosed = false): Point {
  const block = point.node.parentElement?.closest(textFlow);
  const scope = block && surface.contains(block) ? block : surface;
  const walker = surface.ownerDocument.createTreeWalker(scope, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      return node.nodeType === Node.TEXT_NODE || node.nodeName === "BR" || node.nodeName === "HR"
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  const isText = (node: Node | null): node is Text =>
    node?.nodeType === Node.TEXT_NODE && !!operationOf(surface, node as Text, includeClosed);
  const nodes: Text[] = [];
  let offset = point.offset;
  walker.currentNode = point.node;
  for (let prev = walker.previousNode(); isText(prev); prev = walker.previousNode()) {
    nodes.push(prev);
    offset += prev.length;
  }
  nodes.reverse();
  nodes.push(point.node);
  walker.currentNode = point.node;
  for (let next = walker.nextNode(); isText(next); next = walker.nextNode()) nodes.push(next);
  const text = nodes.map((node) => node.data).join("");
  const segment = graphemes.segment(text).containing(offset - (end ? 1 : 0))!;
  let at = end ? segment.index + segment.segment.length : segment.index;
  for (const node of nodes) {
    if (at < node.length || (end && at === node.length)) return { node, offset: at };
    at -= node.length;
  }
  return point;
}

function selectedText(surface: HTMLElement, range: Range): { first: Point; last: Point } | undefined {
  const walker = surface.ownerDocument.createTreeWalker(surface, NodeFilter.SHOW_TEXT);
  walker.currentNode = range.startContainer;
  let node = (range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer : walker.nextNode()) as Text | null;
  let first: Point | undefined;
  let last: Point | undefined;
  for (; node; node = walker.nextNode() as Text | null) {
    if (range.comparePoint(node, 0) > 0) break;
    if (!range.intersectsNode(node)) continue;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    if (start >= end) continue;
    if (!operationOf(surface, node)) return;
    first ??= { node, offset: start };
    last = { node, offset: end };
    if (node === range.endContainer) break;
  }
  if (first && last) return { first, last };
}

/** A selection must consist entirely of text operations in this mounted plan.
 * Never use text from a toolbar, generated summary or adapter as a source leaf. */
export function planSelection(root: HTMLElement, selection: Selection): PlanTextRange[] | undefined {
  if (selection.rangeCount !== 1 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const surface = surfaceOf(root);
  if (!surface || !root.contains(range.commonAncestorContainer) || !surface.contains(range.commonAncestorContainer)) return;
  const selected = selectedText(surface, range);
  if (!selected) return;
  const first = edge(surface, selected.first, false);
  const last = edge(surface, selected.last, true);
  const walker = surface.ownerDocument.createTreeWalker(surface, NodeFilter.SHOW_TEXT);
  walker.currentNode = first.node;
  const ranges: PlanTextRange[] = [];
  for (let node: Text | null = first.node; node; node = walker.nextNode() as Text | null) {
    if (!node.length) continue;
    const op = operationOf(surface, node);
    if (!op) return;
    ranges.push({ op, start: node === first.node ? first.offset : 0, end: node === last.node ? last.offset : node.length });
    if (node === last.node) return ranges;
  }
}

/** Rebuild only a complete sequence on this surface. A missing progressive
 * chunk, a reordered target or an unowned span must not produce a partial mark. */
export function planTextRange(root: HTMLElement, parts: readonly PlanTextRange[]): Range | undefined {
  const surface = surfaceOf(root);
  if (!surface || !parts.length) return;
  const range = surface.ownerDocument.createRange();
  const walker = surface.ownerDocument.createTreeWalker(surface, NodeFilter.SHOW_TEXT);
  for (let i = 0; i < parts.length; i++) {
    const { op, start, end } = parts[i]!;
    const node = textOf(surface, op);
    if (!node || !root.contains(node) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || start >= end || end > node.length || (i && start !== 0) ||
        (i < parts.length - 1 && end !== node.length)) return;
    if (i === 0) {
      const from = edge(surface, { node, offset: start }, false, true);
      if (from.node !== node || from.offset !== start) return;
      range.setStart(node, start);
      walker.currentNode = node;
    } else if (walker.nextNode() !== node) return;
    if (i === parts.length - 1) {
      const to = edge(surface, { node, offset: end }, true, true);
      if (to.node !== node || to.offset !== end) return;
      range.setEnd(node, end);
    }
  }
  return range;
}
