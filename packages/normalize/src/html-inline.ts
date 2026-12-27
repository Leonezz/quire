import type { Element, RootContent } from "hast";
import {
  type Block, type DisplayEquation, type FormulaForm, type Image, type Inline,
  type InlineEquation, type Link, type Span,
} from "@read/content";
import {
  bounded, type Context, descendants, elementPath, hasClass, hasProperty, imageFromElement, isElement,
  isFootnoteBacklink, isText, language, loss, propertyString, registerPicture, safeDest, sameDocumentTargetAnchor,
  serializeMathMl, sourceAnchor, textContent,
} from "./html-source";
import { splitShowNotesTimestamps } from "./shownotes";

// These syntaxes belong to their capture profiles. A code block, URL or ordinary page
// containing the same characters always retains its literal spelling.
function contextualText(c: Context, value: string, path: string, linked: boolean): Inline[] {
  if (linked || (!c.input.showNotes && !c.input.artifact)) return parseText(c, value);
  const out: Inline[] = [];
  const clock = c.doc.meta.primaryMedia;
  if (c.input.showNotes && clock) {
    const durationMs = c.doc.resources[0]?.durationMs;
    for (const part of splitShowNotesTimestamps(value)) {
      if (typeof part === "string") { out.push(...parseText(c, part)); continue; }
      const atMs = Math.round(part.seconds * 1000);
      if (durationMs !== undefined && atMs >= durationMs) {
        out.push(c.text(part.raw));
        continue;
      }
      const id = c.id();
      out.push({ id, func: "link", name: part.label, purpose: "play",
        dest: { kind: "moment", media: clock, atMs }, body: [c.text(part.raw)] });
      c.assess(id, "dest", "show-notes.timestamp", c.loc(path));
    }
    return out;
  }
  let pos = 0;
  for (const run of value.matchAll(/(?:\[[a-f0-9]{16}(?:\s*[,;]\s*[a-f0-9]{16})*\])+/gu)) {
    out.push(...parseText(c, value.slice(pos, run.index)));
    const ids = new Set(run[0].match(/[a-f0-9]{16}/gu));
    for (const materialId of ids) {
      if (!c.citations.has(materialId)) c.citations.set(materialId, c.citations.size + 1);
      const numberText = String(c.citations.get(materialId));
      const id = c.id();
      out.push({ id, func: "ref", kind: "material", dest: { kind: "material", materialId },
        numberText, body: [c.text("[" + numberText + "]")] });
      c.assess(id, "dest", "artifact.material-reference", c.loc(path));
    }
    pos = run.index + run[0].length;
  }
  out.push(...parseText(c, value.slice(pos)));
  return out;
}

function normalizeText(value: string) {
  return value.replace(/\s+/gu, " ");
}

function isEscaped(value: string, index: number) {
  let slashCount = 0;
  for (
    let cursor = index - 1;
    cursor >= 0 && value[cursor] === "\\";
    cursor -= 1
  )
    slashCount += 1;
  return slashCount % 2 === 1;
}

function findNextUnescaped(value: string, token: string, fromIndex: number) {
  let index = value.indexOf(token, fromIndex);
  while (index >= 0 && isEscaped(value, index))
    index = value.indexOf(token, index + 1);
  return index;
}

type MathRange = { end: number; source: string; start: number };

// Pair tokens in one pass. A new opener supersedes an unmatched one instead
// of consuming all following prose up to an unrelated closing delimiter.
function paired(value: string, open: string, close: string) {
  const ranges: MathRange[] = [];
  let start = -1;
  for (let i = 0; i < value.length; i++) {
    const opening = value.startsWith(open, i);
    if ((!opening && !value.startsWith(close, i)) || isEscaped(value, i)) continue;
    if (opening && (start < 0 || open !== close)) {
      start = i;
      i += open.length - 1;
    } else if (start >= 0) {
      ranges.push({ start, end: i + close.length, source: value.slice(start + open.length, i) });
      i += close.length - 1;
      start = -1;
    }
  }
  return ranges;
}

function inlineMathRanges(value: string) {
  const ranges: MathRange[] = [];
  const explicit = paired(value, "\\(", "\\)");
  let index = 0;
  for (let cursor = 0; cursor < value.length; cursor++) {
    const pair = explicit[index];
    if (pair && pair.start === cursor) {
      ranges.push(pair);
      index++;
      cursor = pair.end - 1;
      continue;
    }
    if (value[cursor] !== "$" || isEscaped(value, cursor) || value[cursor - 1] === "$" ||
        value[cursor + 1] === "$" || /\s/u.test(value[cursor + 1] ?? "")) continue;
    const closing = findNextUnescaped(value, "$", cursor + 1);
    if (closing < 0 || (pair && closing >= pair.start)) continue;
    const source = value.slice(cursor + 1, closing);
    if (!source || source.includes("\n") || /\s/u.test(value[closing - 1] ?? "") ||
        /[$A-Za-z0-9_]/u.test(value[closing + 1] ?? "") || /^[0-9.,]+$/u.test(source)) continue;
    ranges.push({ end: closing + 1, source, start: cursor });
    cursor = closing;
  }
  return ranges;
}

const DISPLAY_TEX_ENVIRONMENT =
  /\\(begin|end)\{(equation\*?|align\*?|gather\*?|multline\*?)\}/gu;
function displayEnvironmentRanges(value: string) {
  const ranges = paired(value, "\\[", "\\]");
  const opened = new Map<string, number>();
  for (const match of value.matchAll(DISPLAY_TEX_ENVIRONMENT)) {
    if (isEscaped(value, match.index)) continue;
    const name = match[2]!;
    if (match[1] === "begin") {
      opened.set(name, match.index);
      continue;
    }
    const start = opened.get(name);
    if (start === undefined) continue;
    opened.delete(name);
    const end = match.index + match[0].length;
    ranges.push({ ...withDelimiterWrapper(value, start, end), source: value.slice(start, end) });
  }
  for (const range of paired(value, "\\(", "\\)")) {
    if (/^[ \t]*\n/u.test(range.source) && /\n[ \t]*$/u.test(range.source)) ranges.push(range);
  }
  // Double dollars in ordinary prose are ambiguous. Accept a sequence of
  // display formulas occupying the whole run, including mixed \[...\] and $$.
  const dollars = paired(value, "$$", "$$");
  const order = (a: MathRange, b: MathRange) => a.start - b.start || b.end - a.end;
  if (dollars.length) {
    const all = [...ranges, ...dollars].sort(order);
    let cursor = 0;
    for (const item of all) {
      if (value.slice(cursor, item.start).trim()) return ranges.sort(order);
      cursor = Math.max(cursor, item.end);
    }
    if (!value.slice(cursor).trim()) return all;
  }
  return ranges.sort(order);
}

const DISPLAY_ENVIRONMENT_WRAPPERS = [["\\(", "\\)"], ["$$", "$$"], ["$", "$"]] as const;

/** ruder.io writes <p>\(<br>\begin{align}…\end{align}<br>\)</p>: the delimiters around an environment belong to the formula, not the prose. */
function withDelimiterWrapper(value: string, start: number, end: number) {
  const before = value.slice(0, start).trimEnd();
  const after = value.slice(end);
  const afterStart = end + after.length - after.trimStart().length;
  for (const [opening, closing] of DISPLAY_ENVIRONMENT_WRAPPERS) {
    const openingStart = before.length - opening.length;
    if (
      before.endsWith(opening) &&
      !isEscaped(value, openingStart) &&
      value.startsWith(closing, afterStart)
    )
      return { end: afterStart + closing.length, start: openingStart };
  }
  return { end, start };
}

function formula(context: Context, value: string, block: true): DisplayEquation;
function formula(context: Context, value: string, block: false): InlineEquation;
function formula(context: Context, value: string, block: boolean): DisplayEquation | InlineEquation {
  return {
    id: context.id(), func: "math.equation", block,
    forms: [{ id: context.id(), format: "tex", value }], agreement: "single",
  };
}

export function elementFormula(context: Context, el: Element, block: boolean): DisplayEquation | InlineEquation | undefined {
  const math = el.tagName === "math" ? el : descendants(el, (n) => n.tagName === "math")[0];
  const annotations = descendants(math ?? el, (n) =>
    n.tagName === "annotation" && /tex/iu.test(propertyString(n, "encoding") ?? ""));
  const forms: FormulaForm[] = [];
  const sources = new Set<string>();
  for (const item of annotations.length ? annotations : math ? [] : [el]) {
    const raw = textContent(item).trim();
    const match = /^(?:\\\(([\s\S]*)\\\)|\\\[([\s\S]*)\\\]|\$\$([\s\S]*)\$\$|\$([\s\S]*)\$)$/u.exec(raw);
    const value = (match?.slice(1).find((part) => part !== undefined) ?? raw).trim();
    if (!value || sources.has(value)) continue;
    sources.add(value);
    forms.push({ id: context.id(), format: "tex", value: bounded(context, value) });
  }
  if (math) {
    // An annotation and a visibly different tree must both survive extraction.
    const visible = (n: Element): Element => ({
      ...n, children: n.children.flatMap((child): Element["children"] => !isElement(child) ? [child]
        : child.tagName === "annotation" ? [] : [visible(child)]),
    });
    const presentation = visible(math);
    // Keep the accessible name on the equation, outside the presentation source.
    presentation.properties = { ...presentation.properties };
    delete presentation.properties.alttext;
    if (textContent(presentation).trim() || !forms.length) {
      forms.push({ id: context.id(), format: "mathml", value: serializeMathMl(presentation, context) });
    }
  }
  if (!forms.length) return undefined;
  const id = context.id();
  const alt = propertyString(el, "ariaLabel") || propertyString(el, "title") ||
    (math && (propertyString(math, "ariaLabel") || propertyString(math, "alttext")));
  const label = sourceAnchor(el, context, true);
  const numberText = block && propertyString(el, "dataEquationNumber")?.trim();
  if (math && el !== math) context.anchor(math, { id });
  const agreement = sources.size > 1 ? "conflict" : forms.length > 1 ? "unverified" : "single";
  if (agreement === "conflict") context.doc.diagnostics.push({
    node: id, code: "FORM_CONFLICT", severity: "warning", stage: "normalize",
    detail: "The source provides different TeX annotations.",
  });
  return { id, func: "math.equation", forms, block, agreement,
    ...(numberText ? { numberText: bounded(context, numberText) } : {}),
    ...(alt ? { alt: bounded(context, alt) } : {}), ...(label ? { label } : {}) };
}

export function inlineText(nodes: readonly Inline[]): string {
  return nodes.map((n): string => {
    if (n.func === "text" || n.func === "raw") return n.text;
    if (n.func === "image") return n.alt ?? n.title ?? "";
    if (n.func === "linebreak") return " ";
    if (n.func === "math.equation") return n.alt ?? "";
    return inlineText("body" in n ? n.body : n.fallback);
  }).join("");
}

function parseText(context: Context, text: string) {
  const result: Inline[] = [];
  let start = 0;
  for (const range of inlineMathRanges(text)) {
    if (!range.source.trim() || range.source.includes("\\begin{")) continue;
    if (start < range.start) result.push(context.text(text.slice(start, range.start)));
    result.push(formula(context, range.source.trim(), false));
    start = range.end;
  }
  if (start < text.length) result.push(context.text(text.slice(start)));
  return result;
}

export function compact(nodes: Inline[], trim = true): Inline[] {
  const out: Inline[] = [];
  for (const node of nodes) {
    const prev = out.at(-1);
    if (prev?.func === "text" && node.func === "text" && !prev.label && !node.label) {
      prev.text += node.text;
    } else out.push(node);
  }
  if (trim) {
    const first = out[0], last = out.at(-1);
    if (first?.func === "text") first.text = first.text.trimStart();
    if (last?.func === "text") last.text = last.text.trimEnd();
  }
  return out.filter((node) => node.func !== "text" || !!node.text);
}

const wrappers = new Map<string, "emph" | "strong" | "strike" | "highlight" | "sub" | "super">([
  ["i", "emph"], ["em", "emph"], ["var", "emph"], ["strong", "strong"], ["b", "strong"],
  ["s", "strike"], ["del", "strike"], ["mark", "highlight"], ["sub", "sub"], ["sup", "super"],
]);
const meanings = new Map<string, Span["meaning"]>([
  ["cite", "cite"], ["dfn", "term"], ["abbr", "abbreviation"], ["ins", "insert"], ["kbd", "keyboard"],
  ["q", "quote"], ["time", "time"], ["bdi", "bidi-isolate"], ["bdo", "bidi-override"],
]);

function sharingEndpoint(url: string) {
  const { hostname, pathname } = new URL(url);
  return /^(?:(?:www|mobile|m)\.)?(?:facebook\.com|linkedin\.com|twitter\.com|x\.com|threads\.(?:net|com)|bsky\.app|reddit\.com|pinterest\.com)$/iu.test(hostname) &&
    /^\/(?:intent\/(?:tweet|post|compose)|sharer(?:\.php|\/sharer\.php)?|share(?:Article)?|sharing\/share-offsite|submit|pin\/create)(?:\/|$)/iu.test(pathname);
}

function linkNode(context: Context, el: Element, path: string, body: Inline[]): Inline[] {
  const raw = propertyString(el, "href")?.trim() ?? "";
  if (!raw && (hasProperty(el, "id") || hasProperty(el, "name"))) return body;
  const anchor = sameDocumentTargetAnchor(raw, context.baseUri);
  const url = safeDest(raw, context.baseUri);
  if (!anchor && !url) {
    loss(context, { code: "UNSAFE_LINK_DROPPED", fallback: "children", sourcePath: path, sourceTag: "a" });
    return body;
  }
  const title = propertyString(el, "title")?.trim();
  const name = propertyString(el, "ariaLabel")?.trim() || inlineText(body).trim() || title;
  if (!body.length && !name) return [];
  if (name && !body.length) body.push(context.text(name));
  const id = context.id();
  const dest = anchor ? {
    kind: "unresolved" as const, original: bounded(context, raw),
    ...(url?.kind === "url" ? { fallbackUrl: url.url } : {}),
  } : url!;
  const labelled = name || (url?.kind === "url" ? new URL(url.url).hostname : "Link");
  if (anchor && (context.footnoteTargets.has(anchor) || propertyString(el, "role") === "doc-noteref" ||
      hasProperty(el, "dataFootnoteRef"))) {
    const node: Inline = { id, func: "ref", kind: "footnote", dest, body, ...language(el) };
    // Preserve the authored label for the reader. Plain-text projections can
    // use the declared ordinal without adding a second pair of brackets.
    const marker = body.length === 1 && body[0]?.func === "text" && /^\[(\d+)\]$/u.exec(body[0].text);
    if (marker) node.numberText = marker[1];
    context.pending.push({ node, anchor });
    return [node];
  }
  const share = url?.kind === "url" && sharingEndpoint(url.url);
  const purpose = share ? "share" : hasProperty(el, "download") ? "download" : url?.kind === "email" ? "contact" : "navigate";
  const node: Link = { id, func: "link", name: bounded(context, labelled), body, dest, purpose,
    ...(title ? { title } : {}), ...language(el) };
  if (share) context.assess(id, "purpose", "html.share-endpoint", context.loc(path));
  if (anchor) context.pending.push({ node, anchor });
  return [node];
}

export function singleImage(nodes: readonly Inline[]): Image | undefined {
  if (nodes.length !== 1) return undefined;
  const node = nodes[0]!;
  return node.func === "image" ? node : "body" in node ? singleImage(node.body) : undefined;
}

function inlineElement(el: Element, path: string, c: Context, linked: boolean): Inline[] {
  const tag = el.tagName;
  if (tag === "br") return [{ id: c.id(), func: "linebreak" }];
  if (tag === "code") return [{ id: c.id(), func: "raw", block: false, text: bounded(c, textContent(el)), ...language(el) }];
  if (tag === "img") {
    const image = imageFromElement(el, path, c);
    return image ? [image] : [];
  }
  if (tag === "math" || hasClass(el, "math") || hasClass(el, "katex")) {
    const eq = elementFormula(c, el, false);
    if (eq && !eq.block) return [eq];
  }
  if (tag === "a" && isFootnoteBacklink(el)) return [];
  if (tag === "picture") registerPicture(el, c);
  if (tag === "ruby") {
    const reading = inlines(el.children.filter((n) => isElement(n) && n.tagName === "rt"), path, c, linked);
    const body = inlines(el.children.filter((n) => !isElement(n) || !["rt", "rp"].includes(n.tagName)), path, c, linked);
    return body.length && reading.length ? [{ id: c.id(), func: "q.ruby", body, reading, ...language(el) }] : [...body, ...reading];
  }
  const body = inlines(el.children, path, c, linked || tag === "a");
  if (tag === "a") {
    if (linked) {
      loss(c, { code: "NESTED_LINK_FLATTENED", fallback: "children", sourceTag: tag, sourcePath: path });
      return body;
    }
    return linkNode(c, el, path, body);
  }
  if (!body.length) return [];
  const wrapper = wrappers.get(tag);
  if (wrapper) {
    if (tag === "sup" && body.length === 1 && body[0]?.func === "ref") return body;
    return [{ id: c.id(), func: wrapper, body, ...language(el) }];
  }
  const meaning = meanings.get(tag);
  const value = propertyString(el, tag === "time" ? "dateTime" : "title")?.trim();
  const lang = language(el);
  if (meaning || lang.dir || lang.lang || sourceAnchor(el, c)) {
    return [{ id: c.id(), func: "q.span", body, ...lang, ...(value ? { value } : {}), ...(meaning ? { meaning } : {}) }];
  }
  return body;
}

export function inlines(nodes: readonly RootContent[], parent: string, c: Context, linked = false, startIndex = 0): Inline[] {
  const parts: Inline[] = [];
  nodes.forEach((node, offset) => {
    const i = startIndex + offset;
    if (isText(node)) parts.push(...contextualText(c, bounded(c, normalizeText(node.value)), parent + "/text()[" + i + "]", linked));
    if (!isElement(node)) return;
    let out = inlineElement(node, elementPath(parent, node, i), c, linked);
    const localeGroup = c.localeGroups.get(node);
    if (localeGroup && out.length) {
      if (out.length === 1 && out[0]?.func === "q.span") out[0].localeGroup = localeGroup;
      else out = [{ id: c.id(), func: "q.span", body: out, ...language(node), localeGroup }];
    }
    if (out[0]) c.anchor(node, out[0]);
    parts.push(...out);
  });
  return compact(parts, false);
}

export function paragraphs(nodes: Inline[], c: Context): Block[] {
  const blocks: Block[] = [];
  let pending: Inline[] = [];
  function flush() {
    const body = compact(pending);
    pending = [];
    while (body[0]?.func === "linebreak") body.shift();
    while (body.at(-1)?.func === "linebreak") body.pop();
    if (body.length) blocks.push({ id: c.id(), func: "par", body });
  }
  function append(items: Inline[]) {
    for (const n of items) {
      if (n.func === "linebreak") {
        if (pending.at(-1)?.func === "linebreak") { flush(); continue; }
        if (!pending.length) continue;
      } else if (n.func === "text" && !n.text.trim() && pending.at(-1)?.func === "linebreak") continue;
      pending.push(n);
    }
  }
  for (let i = 0; i < nodes.length;) {
    let node = nodes[i]!;
    if (node.func !== "text" && node.func !== "linebreak") { pending.push(node); i++; continue; }
    const start = i;
    let value = "";
    while (i < nodes.length) {
      node = nodes[i]!;
      if (node.func !== "text" && node.func !== "linebreak") break;
      value += node.func === "text" ? node.text : "\n";
      i++;
    }
    const ranges = displayEnvironmentRanges(value);
    if (!ranges.length) { append(nodes.slice(start, i)); continue; }
    function rest(text: string) {
      const parts = text.split("\n");
      parts.forEach((part, index) => {
        if (index) append([{ id: c.id(), func: "linebreak" }]);
        if (part) append([c.text(part)]);
      });
    }
    let cursor = 0;
    for (const range of ranges) {
      if (range.start < cursor || !range.source.trim()) continue;
      rest(value.slice(cursor, range.start));
      flush();
      c.rulesApplied.add("reader.tex-display-environment");
      blocks.push(formula(c, range.source.trim(), true));
      cursor = range.end;
    }
    rest(value.slice(cursor));
  }
  flush();
  return blocks;
}
