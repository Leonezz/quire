import type { Element, RootContent } from "hast";
import {
  type Block, type DisplayEquation, type FormulaForm, type Image, type Inline,
  type InlineEquation, type Link, type Span,
} from "@read/content";
import {
  bounded, type Context, descendants, elementPath, hasClass, hasProperty, imageFromElement, isElement,
  isFootnoteBacklink, isText, language, loss, propertyString, safeDest, sameDocumentTargetAnchor,
  serializeMathMl, sourceAnchor, textContent,
} from "./html-source";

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

function inlineMathRanges(value: string) {
  const ranges: Array<{ end: number; source: string; start: number }> = [];
  let cursor = 0;
  while (cursor < value.length) {
    if (value.startsWith("\\(", cursor) && !isEscaped(value, cursor)) {
      const end = findNextUnescaped(value, "\\)", cursor + 2);
      if (end >= 0) {
        ranges.push({
          end: end + 2,
          source: value.slice(cursor + 2, end),
          start: cursor,
        });
        cursor = end + 2;
        continue;
      }
    }

    if (
      value[cursor] === "$" &&
      !isEscaped(value, cursor) &&
      value[cursor + 1] !== "$" &&
      !/\s/u.test(value[cursor + 1] ?? "")
    ) {
      const closing = findNextUnescaped(value, "$", cursor + 1);
      if (closing >= 0) {
        const source = value.slice(cursor + 1, closing);
        const previous = value[closing - 1] ?? "";
        const next = value[closing + 1] ?? "";
        const isConservativeMath =
          source.length > 0 &&
          !source.includes("\n") &&
          !/\s/u.test(previous) &&
          next !== "$" &&
          !/[A-Za-z0-9_]/u.test(next) &&
          !/^[0-9.,]+$/u.test(source);
        if (isConservativeMath) {
          ranges.push({ end: closing + 1, source, start: cursor });
          cursor = closing + 1;
          continue;
        }
      }
    }
    cursor += 1;
  }
  return ranges;
}

const DISPLAY_TEX_ENVIRONMENT =
  /\\begin\{(equation\*?|align\*?|gather\*?|multline\*?)\}/gu;
function displayEnvironmentRanges(value: string) {
  const ranges: Array<{ end: number; source: string; start: number }> = [];
  // \[ … \] inside running text is display math too (a footnote holding a formula).
  for (const match of value.matchAll(/\\\[([\s\S]*?)\\\]/gu)) {
    const start = match.index;
    if (isEscaped(value, start)) continue;
    ranges.push({ end: start + match[0].length, source: match[1] ?? "", start });
  }
  for (const match of value.matchAll(DISPLAY_TEX_ENVIRONMENT)) {
    const start = match.index;
    if (isEscaped(value, start)) continue;
    if (ranges.at(-1)?.end && start < (ranges.at(-1)?.end ?? 0)) continue;
    const terminator = `\\end{${match[1]}}`;
    const endStart = findNextUnescaped(
      value,
      terminator,
      start + match[0].length,
    );
    if (endStart < 0) continue;
    const end = endStart + terminator.length;
    ranges.push({ ...withDelimiterWrapper(value, start, end), source: value.slice(start, end) });
  }
  // ruder.io also writes <p>\(<br>v_t = …<br>\)</p>: inline delimiters on lines of their own around a formula display it.
  for (const match of value.matchAll(/\\\([ \t]*\n([\s\S]*?)\n[ \t]*\\\)/gu)) {
    const start = match.index;
    const end = start + match[0].length;
    if (isEscaped(value, start) || ranges.some((range) => start < range.end && range.start < end)) continue;
    ranges.push({ end, source: match[1] ?? "", start });
  }
  return ranges.sort((a, b) => a.start - b.start);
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
    if (textContent(presentation).trim() || !forms.length) {
      forms.push({ id: context.id(), format: "mathml", value: serializeMathMl(presentation, context) });
    }
  }
  if (!forms.length) return undefined;
  const id = context.id();
  const alt = propertyString(el, "title");
  const label = sourceAnchor(el, context, true);
  const agreement = sources.size > 1 ? "conflict" : forms.length > 1 ? "unverified" : "single";
  if (agreement === "conflict") context.doc.diagnostics.push({
    node: id, code: "FORM_CONFLICT", severity: "warning", stage: "normalize",
    detail: "The source provides different TeX annotations.",
  });
  return { id, func: "math.equation", forms, block, agreement, ...(alt ? { alt } : {}), ...(label ? { label } : {}) };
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
    const alt = propertyString(el, "alt")?.trim();
    return image ? [image] : alt && c.doc.diagnostics.at(-1)?.code === "UNSAFE_IMAGE_DROPPED" ? [c.text(alt)] : [];
  }
  if (tag === "math" || hasClass(el, "math") || hasClass(el, "katex")) {
    const eq = elementFormula(c, el, false);
    if (eq && !eq.block) return [eq];
  }
  if (tag === "a" && isFootnoteBacklink(el)) return [];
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

export function inlines(nodes: readonly RootContent[], parent: string, c: Context, linked = false): Inline[] {
  const parts: Inline[] = [];
  nodes.forEach((node, i) => {
    if (isText(node)) parts.push(...parseText(c, bounded(c, normalizeText(node.value))));
    if (!isElement(node)) return;
    const out = inlineElement(node, elementPath(parent, node, i), c, linked);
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
    for (const match of value.matchAll(/\$\$([\s\S]+?)\$\$/gu)) {
      if (match[1]!.trim() && !isEscaped(value, match.index)) {
        ranges.push({ start: match.index, end: match.index + match[0].length, source: match[1]! });
      }
    }
    if (!ranges.length) { append(nodes.slice(start, i)); continue; }
    function rest(text: string) {
      const parts = text.split("\n");
      parts.forEach((part, index) => {
        if (index) append([{ id: c.id(), func: "linebreak" }]);
        if (part) append([c.text(part)]);
      });
    }
    let cursor = 0;
    for (const range of ranges.sort((a, b) => a.start - b.start || b.end - a.end)) {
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
