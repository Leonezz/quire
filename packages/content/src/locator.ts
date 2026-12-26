import { decode } from "./decode";
import type { ContentDocument, SourceLoc } from "./document";
import type { ReaderPlan } from "./plan";
import {
  alignmentSchema, locatorSchema,
  type Binding, type ContentAlignment, type ContentLocator, type ContentProjection, type NodeTarget, type ObjectContext,
} from "./projection";
import { walkContent } from "./semantic";

export type { Binding, ContentAlignment, ContentLocator, ObjectContext } from "./projection";

/** Half-open UTF-16 offsets in one plan text operation, as reported by the DOM. */
export interface ReaderTextRange { op: string; start: number; end: number }
export type ReaderSelectionLocator = ContentLocator & { quote: NonNullable<ContentLocator["quote"]> };
export type LocatorResolution =
  | { status: "exact"; ranges: ReaderTextRange[]; locator: ReaderSelectionLocator }
  | { status: "unresolved" | "ambiguous" | "approximate" };

export interface ReaderLocatorIndex {
  readonly context: ObjectContext;
  readonly cacheKey: string;
  locate(ranges: readonly ReaderTextRange[]): ReaderSelectionLocator | undefined;
  /** Explicit citation search only. This does not relocate a stored annotation. */
  locateQuote(quote: string): LocatorResolution;
  resolve(locator: ContentLocator, alignment?: ContentAlignment): LocatorResolution;
}

// Native annotation storage limits the entire encoded locator to 20,000 Unicode scalars.
const LIMIT = 20_000;
const limits = { maxBytes: 4 * LIMIT, maxStringBytes: 4 * LIMIT, maxRecords: LIMIT, maxDepth: 16 };
const loneSurrogate = /[\uD800-\uDFFF]/u;

function fits(value: string) {
  if (value.length > 2 * LIMIT) return false;
  if (value.length <= LIMIT) return true;
  let count = 0;
  for (const _ of value) if (++count > LIMIT) return false;
  return true;
}

function validSource(loc: SourceLoc) {
  switch (loc.kind) {
    case "bytes": return loc.start < loc.end;
    case "time": return loc.startMs < loc.endMs;
    case "pdf": return loc.rects.every((r) => r.x + r.w <= 1 && r.y + r.h <= 1);
    case "dom": return !loneSurrogate.test(loc.path) && !loneSurrogate.test(loc.part ?? "")
      && (!loc.textRange || loc.textRange.start < loc.textRange.end);
    case "path": return !loneSurrogate.test(loc.path);
    case "unknown": return !loneSurrogate.test(loc.reason);
  }
}

function ownerId(owner: Binding) {
  return owner.kind === "material" ? owner.materialId : owner.itemId;
}

/** Only the v1 JSON object is accepted. Budget before parsing and again after canonical serialization. */
export function parseLocator(value: unknown): ContentLocator | undefined {
  if (typeof value === "string" && !fits(value)) return;
  const result = decode(locatorSchema, value, () => [], limits);
  if (!result.ok) return;
  const locator = result.value;
  if (loneSurrogate.test(ownerId(locator.context.owner)) ||
      (locator.quote && Object.values(locator.quote).some((s) => loneSurrogate.test(s))) ||
      locator.fallback?.some(({ loc }) => !validSource(loc)) || !fits(JSON.stringify(locator))) return;
  return locator;
}

export function serializeLocator(value: ContentLocator): string | undefined {
  const locator = parseLocator(value);
  return locator && JSON.stringify(locator);
}

function sameDocument(a: ObjectContext, b: ObjectContext) {
  return a.documentId === b.documentId && a.owner.kind === b.owner.kind && ownerId(a.owner) === ownerId(b.owner)
    && (a.owner.kind !== "material" || (b.owner.kind === "material" && a.owner.view === b.owner.view));
}

// A single source leaf can be split across several ops. Keep one scalar index per leaf,
// and only allocate a table when the two offset systems actually differ.
interface Leaf { node: string; text: string; order: number; offsets?: Uint32Array }
function leafOf(node: string, text: string, order: number): Leaf {
  if (!/[\u{10000}-\u{10ffff}]/u.test(text)) return { node, text, order };
  const table = new Uint32Array(text.length + 1);
  let size = 0;
  for (const char of text) {
    table[size + 1] = table[size]! + char.length;
    size++;
  }
  return { node, text, order, offsets: table.subarray(0, size + 1) };
}

function utf16(leaf: Leaf, scalar: number) {
  return leaf.offsets ? leaf.offsets[scalar] : scalar <= leaf.text.length ? scalar : undefined;
}

function floorIndex(size: number, offset: number, at: (i: number) => number) {
  let lo = 0, hi = size;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (at(mid) <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

function scalar(leaf: Leaf, offset: number) {
  const table = leaf.offsets;
  return table ? floorIndex(table.length, offset, (i) => table[i]!) : offset;
}

type Mapping = ContentProjection["map"][number];
interface Copy { leaf: Leaf; op: string; opStart: number; nodeStart: number; length: number }
interface Piece extends Copy { run: Run; start: number }
interface Run { text: string; pieces: Piece[]; searchText?: string }
interface Span { run: Run; start: number; end: number }

function exactCopy(leaves: Map<string, Leaf>, op: string, text: string, map: Mapping): Copy | undefined {
  const input = map.inputs[0];
  if (map.mode !== "copy" || map.inputs.length !== 1 || !input || map.output.kind !== "node") return;
  const leaf = leaves.get(input.node);
  if (!leaf || (input.range && input.range.unit !== "scalar")) return;
  const range = map.output.range;
  if (range && range.unit !== "utf16") return;
  const opStart = range?.start ?? 0, opEnd = range?.end ?? text.length;
  const nodeStart = input.range ? utf16(leaf, input.range.start) : 0;
  const nodeEnd = input.range ? utf16(leaf, input.range.end) : leaf.text.length;
  if (nodeStart === undefined || nodeEnd === undefined || opStart < 0 || opStart >= opEnd || opEnd > text.length ||
      opEnd - opStart !== nodeEnd - nodeStart || text.slice(opStart, opEnd) !== leaf.text.slice(nodeStart, nodeEnd)) return;
  return { op, opStart, leaf, nodeStart, length: opEnd - opStart };
}

/** A run ends at every unowned/replaced text span. Concatenation never inserts a
 * guessed space, normalized punctuation or a synthetic label into a source quote. */
function copyIndex(doc: ContentDocument, plan: ReaderPlan, projection: ContentProjection) {
  const leaves = new Map<string, Leaf>();
  let order = 0;
  walkContent(doc.body, (n) => {
    if ((n.func === "text" || n.func === "raw") && n.text.length) {
      if (!loneSurrogate.test(n.text)) leaves.set(n.id, leafOf(n.id, n.text, order));
      order++;
    }
  });
  const rows = new Map<string, Mapping[]>();
  for (const row of projection.map) {
    if (row.output.kind !== "node") continue;
    const group = rows.get(row.output.path);
    if (group) group.push(row);
    else rows.set(row.output.path, [row]);
  }
  const ops = new Map(plan.ops.map((op) => [op.id, op]));
  const copies = new Map(plan.copy.map((c) => [c.id, c.value]));
  const parts: (Copy | undefined)[] = [];
  const ends = new Map<Leaf, number>();
  const ambiguous = new Set<Leaf>();
  function visit(id: string) {
    const op = ops.get(id)!;
    if (op.op === "text") {
      const text = copies.get(op.copy);
      if (text === undefined) { parts.push(undefined); return; }
      if (!text) return;
      const group = rows.get(id) ?? [];
      const chunks = group.map((row) => exactCopy(leaves, id, text, row));
      // Refuse mixed ownership inside one op. An absent prefix/suffix is a boundary too.
      if (!chunks.length || !chunks.every((c) => c !== undefined)) { parts.push(undefined); return; }
      chunks.sort((a, b) => a.opStart - b.opStart);
      if (chunks.some((c, i) => i > 0 && chunks[i - 1]!.opStart + chunks[i - 1]!.length > c.opStart)) {
        parts.push(undefined);
        return;
      }
      let end = 0;
      for (const piece of chunks) {
        if (piece.opStart !== end) parts.push(undefined);
        end = piece.opStart + piece.length;
        if ((ends.get(piece.leaf) ?? 0) > piece.nodeStart) ambiguous.add(piece.leaf);
        ends.set(piece.leaf, piece.nodeStart + piece.length);
        parts.push(piece);
      }
      if (end < text.length) parts.push(undefined);
      return;
    }
    if (op.op === "fold") {
      if (op.summaryChildren) op.summaryChildren.forEach(visit);
      else parts.push(undefined);
    }
    if ("children" in op) op.children.forEach(visit);
    if (op.op === "surface" || (op.op === "control" && op.nameDisplay === "after")) parts.push(undefined);
  }
  visit(plan.root);

  const runs: Run[] = [];
  const byOp = new Map<string, Piece[]>(), byNode = new Map<string, Piece[]>();
  function add(map: Map<string, Piece[]>, key: string, piece: Piece) {
    const list = map.get(key);
    if (list) list.push(piece);
    else map.set(key, [piece]);
  }
  let prev: Piece | undefined;
  for (const part of parts) {
    if (!part || ambiguous.has(part.leaf)) { prev = undefined; continue; }
    const { leaf, nodeStart, length } = part;
    const adjacent = prev && (prev.leaf === leaf ? prev.nodeStart + prev.length === nodeStart
      : prev.leaf.order + 1 === leaf.order && prev.nodeStart + prev.length === prev.leaf.text.length && !nodeStart);
    const run: Run = adjacent ? prev!.run : { text: "", pieces: [] };
    if (!adjacent) runs.push(run);
    const piece: Piece = { ...part, run, start: run.text.length };
    run.text += leaf.text.slice(nodeStart, nodeStart + length);
    run.pieces.push(piece);
    add(byOp, piece.op, piece);
    add(byNode, leaf.node, piece);
    prev = piece;
  }
  return { runs, byOp, byNode };
}

type Index = ReturnType<typeof copyIndex>;
function boundary(text: string, offset: number) {
  const unit = text.charCodeAt(offset);
  return !(unit >= 0xdc00 && unit <= 0xdfff);
}

/** Require a complete, ordered, gap-free inverse for every supplied interval. */
function spanOf(index: Index, input: readonly (ReaderTextRange | NodeTarget)[]): Span | undefined {
  let span: Span | undefined;
  for (const range of input) {
    const op = "op" in range;
    const parts = op ? index.byOp.get(range.op) : index.byNode.get(range.node);
    if (!parts || (!op && !range.range)) return;
    const start = op ? range.start : utf16(parts[0]!.leaf, range.range!.start);
    const end = op ? range.end : utf16(parts[0]!.leaf, range.range!.end);
    if (start === undefined || end === undefined || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || start >= end) return;
    const key = op ? "opStart" : "nodeStart";
    let i = floorIndex(parts.length, start, (at) => parts[at]![key]);
    let cursor = start;
    while (cursor < end) {
      const piece = parts[i++];
      if (!piece || cursor < piece[key] || cursor >= piece[key] + piece.length) return;
      const at = piece.start + cursor - piece[key];
      const next = Math.min(end, piece[key] + piece.length);
      const stop = at + next - cursor;
      if (!boundary(piece.run.text, at) || !boundary(piece.run.text, stop)) return;
      if (!span) span = { run: piece.run, start: at, end: stop };
      else if (span.run === piece.run && span.end === at) span.end = stop;
      else return;
      if (span.end - span.start > LIMIT * 2) return;
      cursor = next;
    }
  }
  return span;
}

function describe(context: ObjectContext, { run, start, end }: Span): Extract<LocatorResolution, { status: "exact" }> | undefined {
  const targets: NodeTarget[] = [], ranges: ReaderTextRange[] = [];
  let i = floorIndex(run.pieces.length, start, (at) => run.pieces[at]!.start);
  for (; i < run.pieces.length; i++) {
    const piece = run.pieces[i]!;
    if (piece.start >= end) break;
    const from = Math.max(0, start - piece.start), to = Math.min(piece.length, end - piece.start);
    const { leaf, nodeStart, op, opStart } = piece;
    const prior = targets.at(-1);
    const last = scalar(leaf, nodeStart + to);
    if (prior?.node === leaf.node) prior.range!.end = last;
    else targets.push({ node: leaf.node, range: { unit: "scalar", start: scalar(leaf, nodeStart + from), end: last } });
    const previous = ranges.at(-1);
    if (previous?.op === op) previous.end = opStart + to;
    else ranges.push({ op, start: opStart + from, end: opStart + to });
  }
  const text = run.text;
  // Clip context at scalar boundaries, including when supplementary characters straddle the window.
  const prefix = Array.from(text.slice(Math.max(0, start - 64), start)).slice(-32).join("");
  const suffix = Array.from(text.slice(end, end + 64)).slice(0, 32).join("");
  const locator: ReaderSelectionLocator = {
    schema: "content.locator.v1", context, targets, quote: { prefix, exact: text.slice(start, end), suffix },
  };
  return fits(JSON.stringify(locator)) ? { status: "exact", locator, ranges } : undefined;
}

const unresolved = { status: "unresolved" } as const;
const ambiguous = { status: "ambiguous" } as const;

function uniqueMatch(index: Index, needle: string, read: (run: Run) => string): Span | typeof ambiguous | typeof unresolved {
  let match: Span | undefined;
  for (const run of index.runs) {
    const text = read(run);
    const found = text.indexOf(needle);
    if (found < 0) continue;
    if (match || text.indexOf(needle, found + 1) >= 0) return ambiguous;
    match = { run, start: found, end: found + needle.length };
  }
  return match ?? unresolved;
}

function contextMatch(index: Index, context: ObjectContext, quote: ContentLocator["quote"]): LocatorResolution {
  if (!quote || (!quote.prefix.trim() && !quote.suffix.trim())) return unresolved;
  const match = uniqueMatch(index, quote.prefix + quote.exact + quote.suffix, (run) => run.text);
  if ("status" in match) return match;
  match.start += quote.prefix.length;
  match.end -= quote.suffix.length;
  return describe(context, match) ?? unresolved;
}

function citation(index: Index, context: ObjectContext, quote: string): LocatorResolution {
  if (!fits(quote) || loneSurrogate.test(quote)) return unresolved;
  const needle = quote.trim().replace(/\s+/gu, " ");
  if (!needle) return unresolved;
  const match = uniqueMatch(index, needle, (run) => run.searchText ??= run.text.replace(/\s+/gu, " "));
  if ("status" in match) return match;
  // Only the unique hit needs an inverse. A compressed whitespace run before the
  // hit shifts both ends, one inside the hit shifts only its end.
  const { run } = match;
  if (run.text.length !== run.searchText!.length) {
    for (const space of run.text.matchAll(/\s{2,}/gu)) {
      if (space.index >= match.end) break;
      if (space.index < match.start) match.start += space[0].length - 1;
      match.end += space[0].length - 1;
    }
  }
  return describe(context, match) ?? unresolved;
}

function sameTarget(a: NodeTarget, b: NodeTarget | undefined) {
  return a.node === b?.node && a.range?.start === b.range?.start && a.range?.end === b.range?.end;
}

function aligned(locator: ContentLocator, context: ObjectContext, alignment: ContentAlignment): NodeTarget[] | Exclude<LocatorResolution, { status: "exact" }> {
  const checked = decode(alignmentSchema, alignment, () => []);
  if (!checked.ok) return unresolved;
  const { from, to, links } = checked.value;
  if (!sameDocument(from, locator.context) || from.revision !== locator.context.revision ||
      !sameDocument(to, context) || to.revision !== context.revision) return unresolved;
  // A link may cover several old leaves or split a single old range across new leaves.
  // Never apply a node-level link to a substring by carrying an offset across revisions.
  const candidates = new Map<string, typeof links>();
  for (const link of links) {
    const key = link.source[0]!.node;
    const entries = candidates.get(key);
    if (entries) entries.push(link);
    else candidates.set(key, [link]);
  }
  const result: NodeTarget[] = [];
  for (let i = 0; i < locator.targets.length;) {
    const group = candidates.get(locator.targets[i]!.node);
    if (!group) return unresolved;
    const matches = group.filter((link) => link.source.every((s, j) => sameTarget(s, locator.targets[i + j])));
    if (matches.length > 1) return ambiguous;
    const match = matches[0];
    if (!match) return unresolved;
    if (match.status !== "exact") return { status: match.status };
    for (const target of match.targets) result.push(target);
    i += match.source.length;
  }
  return result;
}

/**
 * Construct once in the host, after validating document, plan and projection together.
 * No process-wide lookup by op id, document id, quote or revision is permitted.
 */
export function createReaderLocatorIndex(
  doc: ContentDocument, plan: ReaderPlan, projection: ContentProjection, owner: Binding,
): ReaderLocatorIndex {
  const { documentId, revision } = doc;
  const { key } = plan;
  if (projection.target !== "reader" || projection.state === "failed" ||
      key.documentId !== documentId || key.revision !== revision ||
      projection.documentId !== documentId || projection.revision !== revision ||
      key.projectionId !== projection.projectionId || key.outputIdentity !== projection.outputIdentity) {
    throw new TypeError("Reader locator input identities do not match.");
  }
  const context = locatorSchema.shape.context.parse({ owner, documentId, revision });
  if (loneSurrogate.test(ownerId(context.owner))) throw new TypeError("Invalid locator owner.");
  Object.freeze(context.owner);
  Object.freeze(context);
  const cacheKey = JSON.stringify([context, key.projectionId, key.outputIdentity]);
  const index = copyIndex(doc, plan, projection);
  return {
    context, cacheKey,
    locate(ranges) {
      if (ranges.some((r) => typeof r.op !== "string")) return;
      const span = spanOf(index, ranges);
      return span && describe(context, span)?.locator;
    },
    locateQuote(quote) {
      return citation(index, context, quote);
    },
    resolve(input, alignment) {
      const locator = parseLocator(input);
      if (!locator || !sameDocument(locator.context, context) || !locator.targets.every((t) => t.range)) return unresolved;
      if (locator.quote && locator.targets.reduce((n, t) => n + t.range!.end - t.range!.start, 0)
          !== Array.from(locator.quote.exact).length) return unresolved;
      const current = locator.context.revision === revision;
      let targets = locator.targets;
      if (!current) {
        if (!alignment) return contextMatch(index, context, locator.quote);
        const result = aligned(locator, context, alignment);
        if (!Array.isArray(result)) return result;
        targets = result;
      }
      const span = spanOf(index, targets);
      if (!span || (locator.quote && span.run.text.slice(span.start, span.end) !== locator.quote.exact)) return unresolved;
      const resolved = describe(context, span);
      if (!resolved) return unresolved;
      if (current && locator.fallback) {
        resolved.locator.fallback = locator.fallback;
        if (!fits(JSON.stringify(resolved.locator))) return unresolved;
      }
      return resolved;
    },
  };
}
