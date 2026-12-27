import type { Element, Root, RootContent } from "hast";
import type { Actions, Block, Callout, ContentDocument, Heading, Image, Inline, Link, MetadataField, Terms } from "@read/content";
import { ContentDraft, type SourceInput } from "./content-draft";
import {
  Context, type HtmlInput, FLOW_ELEMENT_TAGS, INLINE_CONTAINER_TAGS, bounded, codeText, containsFlowElement,
  descendants, elementPath, hasClass, hasProperty, isDisplayMathElement, isElement, isFootnoteSection,
  isStandaloneBlockCode, isText, language, languageFromCode, parseSource, propertyString, sourceAnchor, textContent,
} from "./html-source";
import { compact, elementFormula, inlines, inlineText, paragraphs, singleImage } from "./html-inline";
import { tableBlocks } from "./html-table";
import { Utf8Budget } from "./output-budget";
import { scholarlyPage, scholarlyPdf } from "./platforms/web/docs/scholarly-venues";

export const CALLOUT_KINDS = ["note", "tip", "important", "key-point", "warning", "caution"] as const;
export type CalloutKind = typeof CALLOUT_KINDS[number];

function callout(el: Element, body: Block[], path: string, c: Context): Callout | undefined {
  if (!hasProperty(el, "dataCallout")) return;
  const declared = propertyString(el, "dataCallout")?.trim().toLowerCase();
  const kind = CALLOUT_KINDS.find((candidate) => candidate === declared) ?? "note";
  const id = c.id();
  c.assess(id, "kind", "html.declared-callout", c.loc(path));
  return { id, func: "q.callout", kind, body, ...language(el) };
}

function signedInt(el: Element, key: string) {
  const attr = propertyString(el, key);
  const num = Number(attr);
  return attr?.trim() && Number.isSafeInteger(num) ? num : undefined;
}

function list(el: Element, path: string, c: Context): Block[] {
  const children = el.children.filter((child): child is Element => isElement(child) && child.tagName === "li");
  const items = children.flatMap((li, i) => {
    const body = flow(li.children, elementPath(path, li, i), c);
    if (!body.length) return [];
    const flag = propertyString(li, "dataChecked");
    const item = { id: c.id(), body, ...language(li), ...(flag === "true" || flag === "false" ? { checked: flag === "true" } : {}) };
    c.anchor(li, item);
    return [{ item, value: signedInt(li, "value") }];
  });
  if (!items.length) return flow(el.children, path, c);
  const base = { id: c.id(), ...language(el) };
  if (el.tagName === "ul") return [{ ...base, func: "list", items: items.map(({ item }) => ({ ...item, func: "list.item" })) }];
  const start = signedInt(el, "start");
  return [{
    ...base, func: "enum", ...(start !== undefined ? { start } : {}), ...(hasProperty(el, "reversed") ? { reversed: true } : {}),
    items: items.map(({ item, value }) => {
      return { ...item, func: "enum.item", ...(value !== undefined ? { value } : {}) };
    }),
  }];
}

function stateOf(value: string): MetadataField["state"] {
  if (/^(?:withdrawn|superseded|replaced|deprecated|obsoleted?|rejected|deferred|stagnant|abandoned|historic|retracted|inactive)\b/iu.test(value)) return "withdrawn";
  if (/^(?:draft|experimental|proposed|review|last\s+call|candidate|provisional|tentative|stage\s*[0-3]\b|work\s+in\s+progress|beta|pending)\b/iu.test(value)) return "pending";
  if (/^(?:final|active|accepted|living(?:\s+standard)?|published|approved|stable|complete|implemented)\b/iu.test(value)) return "active";
  if (/^(?:standards\s+track|best\s+current\s+practice|stage\s*4\b|informational)\b/iu.test(value)) return "informational";
  return "unknown";
}

const fieldKind = new Map<string, MetadataField["key"]>([
  ["status", "status"], ["stage", "status"], ["state", "status"], ["version", "version"],
  ["venue", "venue"], ["award", "award"], ["year", "year"], ["authors", "author"], ["author", "author"],
  ["published", "date"], ["date", "date"], ["doi", "doi"], ["paper", "identifier"], ["type", "type"],
  ["replaces", "replaces"], ["requires", "requires"],
]);

function definitions(el: Element, path: string, c: Context): Block[] {
  const entries: Terms["entries"] = [];
  const pending: Block[] = [];
  const fields: MetadataField[] = [];
  const metadata = propertyString(el, "dataVariant") === "metadata";
  let terms: Inline[][] = [], values: Block[][] = [];
  function flush() {
    if (terms.length && values.length) {
      if (metadata && terms.length === 1) {
        const label = terms[0]!;
        const name = inlineText(label).replace(/[:：]\s*$/u, "").trim().toLowerCase();
        const key = fieldKind.get(name) ?? "other";
        const id = c.id();
        const value = values.flat();
        const content = value[0]?.func === "par" ? inlineText(value[0].body).trim() : "";
        const state = key === "status" ? stateOf(content) : undefined;
        fields.push({ id, label, value, key, ...(state ? { state } : {}) });
        if (state) c.assess(id, "state", "html.metadata-status", c.loc(path), state === "unknown" ? "unknown" : "medium");
      } else entries.push({ id: c.id(), terms, definitions: values });
    } else {
      for (const term of terms) pending.push({ id: c.id(), func: "par", body: term });
      pending.push(...values.flat());
    }
    terms = [];
    values = [];
  }
  function emitEntries() {
    if (entries.length) pending.push({ id: c.id(), func: "terms", entries: entries.splice(0), ...language(el) });
    if (fields.length) pending.push({ id: c.id(), func: "q.metadata", fields: fields.splice(0), ...language(el) });
  }
  const items = el.children.filter(isElement).flatMap((n) => n.tagName === "div" ? n.children.filter(isElement) : [n]);
  items.forEach((item, i) => {
    const childPath = elementPath(path, item, i);
    if (item.tagName === "dt") {
      if (values.length) flush();
      const body = compact(inlines(item.children, childPath, c));
      // A terms entry can contain several independently addressable dt/dd
      // elements. Keep each target on its own first emitted content node.
      if (body[0]) {
        c.anchor(item, body[0]);
        terms.push(body);
      }
    } else if (item.tagName === "dd") {
      const body = flow(item.children, childPath, c);
      if (body[0]) {
        c.anchor(item, body[0]);
        values.push(body);
      }
    } else {
      flush();
      emitEntries();
      pending.push(...flow([item], childPath, c));
    }
  });
  flush();
  emitEntries();
  return pending;
}

/** Some mail-to-Markdown conversions put a one-cell layout table *inside*
 * each link. Match the complete parsed row after URL validation. Neither
 * punctuation nor a single share label is enough to change a paragraph. */
function markdownShareRow(block: Block, path: string, c: Context): Block[] | undefined {
  if (block.func !== "par" || block.label || block.body[0]?.func !== "text") return;
  const boundary = block.body.findIndex((n) => n.func === "linebreak");
  const count = boundary < 0 ? block.body.length : boundary;
  if (count < 4 || count % 2) return;
  const cells: { link: Link; image: Image; name: string }[] = [];
  for (let i = 0; i < count; i += 2) {
    const divider = block.body[i]!, link = block.body[i + 1]!;
    if (divider.func !== "text" || !/^\s*\|[|\s]*$/u.test(divider.text) || divider.label ||
        link.func !== "link" || link.dest.kind !== "url" || link.body.length !== 4 ||
        (link.purpose !== "navigate" && link.purpose !== "share")) return;
    const [bar, image, br, rule] = link.body;
    if (bar?.func !== "text" || bar.text.trim() !== "|" || bar.label ||
        image?.func !== "image" || image.role !== "unknown" ||
        br?.func !== "linebreak" || br.label || rule?.func !== "text" || rule.text.trim() !== "---" || rule.label) return;
    const name = image.alt?.trim();
    if (!name || !/^share on \S/iu.test(name)) return;
    cells.push({ link, image, name });
  }
  const by = "markdown.share-layout-row";
  const items = cells.map(({ link, image, name }): Link => {
    c.assess(link.id, "purpose", by, c.loc(path));
    c.assess(image.id, "role", by, c.loc(path));
    return { ...link, purpose: "share", name, body: [{ ...image, role: "icon" }] };
  });
  c.assess(block.id, "purpose", by, c.loc(path));
  c.rulesApplied.add(by + "@1");
  const group: Actions = { id: block.id, func: "q.actions", name: "Share", purpose: "share", sourceFlow: "row", items };
  const rest = boundary < 0 ? [] : block.body.slice(boundary + 1);
  return rest.length ? [group, { ...block, id: c.id(), body: rest }] : [group];
}

function actionGroup(el: Element, body: Block[], path: string, c: Context): Actions | undefined {
  const links: Link[] = [];
  for (const block of body) {
    // Replacing a named container would strand a fragment target.
    if (block.func !== "par" || block.label) return;
    for (const entry of block.body) {
      if (entry.func === "text" && !entry.text.trim()) continue;
      if (entry.func !== "link") return;
      links.push(entry);
    }
  }
  if (links.length < 2) return;
  const declared = propertyString(el, "dataFlow");
  const icons = links.map((link) => singleImage(link.body));
  if (c.producerKey === "email" && propertyString(el, "dataGroup") === "share" &&
      links.every((link, i) => link.dest.kind === "url" && !!icons[i] && /^share on \S/iu.test(link.name))) {
    for (const link of links) {
      link.purpose = "share";
      c.assess(link.id, "purpose", "email.beehiiv.share", c.loc(path));
    }
  }
  const iconRow = icons.every((img) => img?.role === "icon" || img?.role === "emoji" ||
    (img?.role === "unknown" && (img.sourceBox?.widthPx ?? Infinity) <= 32 && (img.sourceBox?.heightPx ?? Infinity) <= 32));
  const shares = links.every((link) => link.purpose === "share");
  const downloads = links.every((link) => link.purpose === "download");
  if (!shares && !downloads && !iconRow && !declared) return;
  if (!shares && !downloads && !iconRow && !icons.every((img) => !!img && (img.sourceBox?.widthPx ?? Infinity) <= 36)) return;
  if (!declared && body.length > 1 && !shares) return;
  const sourceFlow = declared === "row" || declared === "column" ? declared : body.length === 1 ? "row" : "unknown";
  const purpose = shares ? "share" : downloads ? "download" : links.every((link) => link.purpose === "navigate") ? "navigate" : "mixed";
  const name = propertyString(el, "ariaLabel")?.trim() || (shares ? "Share" : downloads ? "Downloads" : "Links");
  const id = c.id();
  for (const image of icons) {
    if (image?.role === "unknown" && (iconRow || (image.sourceBox?.widthPx ?? Infinity) <= 36)) {
      image.role = "icon";
      c.assess(image.id, "role", "html.compact-action-images", c.loc(path), "medium");
    }
  }
  c.assess(id, "purpose", shares ? "html.share-group" : "html.link-group", c.loc(path), shares || downloads ? "high" : "medium");
  return { id, func: "q.actions", purpose, sourceFlow, name, items: links, ...language(el) };
}

function figure(el: Element, path: string, c: Context): Block[] {
  const algorithm = hasProperty(el, "dataReaderAlgorithm");
  const captions = el.children.filter(isElement).filter((n) => n.tagName === "figcaption");
  const body = flow(el.children.filter((n) => !isElement(n) || n.tagName !== "figcaption"), path, c);
  // Only move a single, trailing inline credit to the credit slot. A nested
  // credit may inherit a link, language or emphasis from the surrounding caption.
  const candidates = captions.flatMap((caption) =>
    descendants(caption, (n) => hasClass(n, "credit") || hasClass(n, "source")));
  const last = captions.at(-1)?.children.filter((n) => !isText(n) || n.value.trim()).at(-1);
  const creditNode = body.length && last && isElement(last) && candidates.length === 1 && candidates[0] === last &&
    !FLOW_ELEMENT_TAGS.has(last.tagName) && !containsFlowElement(last) ? last : undefined;
  const caption = captions.flatMap((n, i) =>
    flow(creditNode ? n.children.filter((child) => child !== creditNode) : n.children, elementPath(path, n, i), c));
  if (!body.length) return caption;
  const credit = creditNode ? compact(inlines([creditNode], path + "/credit", c)) : [];
  const first = body[0]!;
  const kind = algorithm ? "algorithm" : body.length !== 1 ? "compound"
    : first.func === "table" ? "table" : first.func === "raw" ? "listing"
    : first.func === "par" && singleImage(first.body) ? "image" : "compound";
  const image = first.func === "par" ? singleImage(first.body) : undefined;
  const line = caption.length === 1 && caption[0]?.func === "par" ? caption[0] : undefined;
  if (image?.alt && line && inlineText(line.body).trim() === image.alt.trim()) {
    c.doc.relations.push({ kind: "sameMeaning", from: image.id, field: "alt", to: line.id });
    c.assess(image.id, "alt", "html.identical-caption", c.loc(path));
  }
  const id = c.id();
  if (credit.length) c.assess(id, "credit", "html.marked-figure-credit", c.loc(path));
  return [{ id, func: "figure", kind, body, ...(caption.length ? { caption } : {}),
    ...(credit.length ? { credit } : {}), ...language(el) }];
}

/** Only the publisher adapter's abstract and its own declared download carry
 * work-level semantics. Leave ordinary links and metadata rows in the body. */
function publicationDownloads(el: Element, path: string, c: Context) {
  const format = propertyString(el, "dataSourceFormat");
  const { meta } = c.doc;
  if (!format || !meta.canonical || c.doc.sources[0]?.kind !== "html") return;
  const source = new URL(meta.canonical);
  const page = scholarlyPage(format, source);
  if (!page) return;
  const abstract = el.children.find((node) => isElement(node) && node.tagName === "section" &&
    propertyString(node, "role") === "doc-abstract" && textContent(node).trim());
  if (!abstract) return;
  meta.extent = "abstract";
  meta.workKind = page.workKind;
  c.doc.profiles = ["scholarly"];
  c.assess(meta.id, "extent", "html." + format, c.loc(path));
  c.assess(meta.id, "work-kind", "html." + format, c.loc(path));
  const consumed = new Set<Element>();
  for (const [i, node] of el.children.entries()) {
    if (!isElement(node) || node.tagName !== "div") continue;
    const group = propertyString(node, "dataGroup");
    if (group !== "citation-pdf" && group !== "download-pdf") continue;
    const link = node.children[0];
    if (node.children.length !== 1 || !link || !isElement(link) || link.tagName !== "a" || !hasProperty(link, "download")) continue;
    // A title, accessible name or fragment target makes this more than the
    // adapter's bare download marker, even when its visible text says PDF.
    if (Object.keys(node.properties).some((key) => key !== "dataGroup" && key !== "role") ||
        Object.keys(link.properties).some((key) => key !== "href" && key !== "download")) continue;
    const label = link.children[0];
    if (link.children.length !== 1 || !label || !isText(label) || label.value !== "PDF") continue;
    const url = scholarlyPdf(page, source, propertyString(link, "href") ?? "");
    if (!url) continue;
    const existing = meta.companions?.[0]?.dest;
    if (existing && (existing.kind !== "url" || existing.url !== url)) continue;
    if (!existing) {
      meta.companions = [{ kind: "pdf", dest: { kind: "url", url }, name: "Read PDF" }];
      const by = group === "citation-pdf" ? "html.citation-pdf-url" : "html.publication-pdf";
      c.assess(meta.id, "companions", by, c.loc(elementPath(elementPath(path, node, i), link, 0)));
    }
    consumed.add(node);
  }
  return consumed;
}

function fromElement(el: Element, path: string, c: Context): Block[] {
  const tag = el.tagName;
  if (/^h[1-6]$/u.test(tag)) {
    const body = compact(inlines(el.children, path, c));
    if (!body.length) return [];
    const label = sourceAnchor(el, c, true);
    const heading: Heading = { id: c.id(), func: "heading", level: Number(tag[1]), body, ...language(el), ...(label ? { label } : {}) };
    return [heading];
  }
  if (tag === "hr") return [{ id: c.id(), func: "q.divider" }];
  if (tag === "table") return tableBlocks(el, path, c, flow);
  if (tag === "figure") return figure(el, path, c);
  if (tag === "math" || isDisplayMathElement(el)) {
    const math = elementFormula(c, el, true);
    return math?.block ? [math] : [];
  }
  if (tag === "pre" || tag === "code") {
    const code = el.children.find((n): n is Element => isElement(n) && n.tagName === "code");
    const syntax = (code && languageFromCode(code)) ?? languageFromCode(el);
    const info = propertyString(el, "dataMeta")?.trim();
    const text = bounded(c, codeText(el));
    const block: Block = { id: c.id(), func: "raw", block: true, text, ...language(el),
      ...(syntax ? { syntax } : {}), ...(info ? { info } : {}) };
    // Preformatted markup is represented by one literal. Its named productions
    // still belong to this block, even though the inline markup is gone.
    for (const child of descendants(el, (n) => hasProperty(n, "id") || hasProperty(n, "name"))) {
      c.anchor(child, { id: block.id });
    }
    return [block];
  }
  if (isFootnoteSection(el)) {
    const notes = descendants(el, (n) => n.tagName === "li" && !!propertyString(n, "id"));
    if (notes.length) {
      const result: Block[] = [];
      for (const [i, li] of notes.entries()) {
        const body = flow(li.children, elementPath(path, li, i), c);
        if (!body.length) continue;
        const label = sourceAnchor(li, c, true);
        const id = c.id();
        c.anchor(li, { id });
        result.push({ id, func: "q.footnote", body, ...(label ? { label } : {}), numberText: String(i + 1) });
      }
      return result;
    }
  }
  if (tag === "ul" || tag === "ol") return list(el, path, c);
  if (tag === "dl") return definitions(el, path, c);
  if (tag === "details") {
    const top = el.children.find((n): n is Element => isElement(n) && n.tagName === "summary");
    const summary = top ? compact(inlines(top.children, path + "/summary", c)) : [];
    const body = flow(el.children.filter((n) => n !== top), path, c);
    if (summary.length && body.length) return [{ id: c.id(), func: "q.disclosure", summary, body, ...language(el) }];
    return summary.length ? [{ id: c.id(), func: "par", body: summary }] : body;
  }
  const consumed = tag === "article" ? publicationDownloads(el, path, c) : undefined;
  const body = flow(el.children, path, c, tag === "p", consumed);
  if (!body.length) return [];
  if (tag === "p" && c.input.kind === "markdown" && body.length === 1) {
    const row = markdownShareRow(body[0]!, path, c);
    if (row) return row;
  }
  const group = actionGroup(el, body, path, c);
  if (group) return [group];
  const lang = language(el);
  if (tag === "blockquote") return [callout(el, body, path, c) ?? { id: c.id(), func: "quote", block: true, body, ...lang }];
  if (tag === "section") {
    const abstract = propertyString(el, "role") === "doc-abstract" || hasClass(el, "abstract");
    const id = c.id();
    if (abstract) c.assess(id, "role", "html.abstract-section", c.loc(path));
    return [{ id, func: "q.section", role: abstract ? "abstract" : "body", body, ...lang }];
  }
  if (tag === "aside" && c.producerKey === "email" && propertyString(el, "dataGroup") === "sponsor") {
    const id = c.id();
    c.assess(id, "role", "email.beehiiv.sponsor", c.loc(path));
    return [{ id, func: "q.aside", role: "sponsor", body, ...lang }];
  }
  if (tag === "aside" || tag === "nav") return [{ id: c.id(), func: "q.aside", role: tag === "nav" ? "navigation" : "sidebar", body, ...lang }];
  if (hasProperty(el, "dataAlgorithmLine")) {
    const indent = Math.max(0, Math.min(16, signedInt(el, "dataIndent") ?? 0));
    const numberText = propertyString(el, "dataLine")?.trim();
    for (const block of body) if (block.func === "par") {
      block.role = "algorithm-line";
      block.indent = indent;
      if (numberText) block.numberText = numberText;
    }
  }
  if (lang.lang || lang.dir) {
    if (body.length === 1) return [{ ...lang, ...body[0]! }];
    return [{ id: c.id(), func: "q.group", purpose: "sequence", body, ...lang }];
  }
  return body;
}

function flow(nodes: readonly RootContent[], parent: string, c: Context, paragraph = false, consumed?: ReadonlySet<Element>): Block[] {
  const result: Block[] = [];
  // Preserve child indices across both consumed blocks and inline runs.
  let start = 0;
  function flush(end: number) {
    if (start < end) {
      const run = start === 0 && end === nodes.length ? nodes : nodes.slice(start, end);
      result.push(...paragraphs(inlines(run, parent, c, false, start), c));
    }
    start = end + 1;
  }
  for (const [i, el] of nodes.entries()) {
    if (!isElement(el)) continue;
    if (FLOW_ELEMENT_TAGS.has(el.tagName) || isDisplayMathElement(el) ||
        (el.tagName === "math" && propertyString(el, "display") === "block") ||
        (!paragraph && el.tagName === "code" && isStandaloneBlockCode(el)) ||
        (INLINE_CONTAINER_TAGS.has(el.tagName) && containsFlowElement(el))) {
      flush(i);
      if (consumed?.has(el)) continue;
      const path = elementPath(parent, el, i);
      let blocks = fromElement(el, path, c);
      const localeGroup = c.localeGroups.get(el);
      if (localeGroup && blocks.length) {
        blocks = [{ id: c.id(), func: "q.group", purpose: "sequence", body: blocks, ...language(el), localeGroup }];
      }
      if (blocks[0]) c.anchor(el, blocks[0]);
      result.push(...blocks);
    }
  }
  flush(nodes.length);
  return result;
}

function bindTitle(c: Context, body: Block[]) {
  const title = c.input.title;
  if (!title) return;
  const comparable = (s: string) => s.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
  const key = comparable(title);
  const candidates: Heading[] = [];
  for (const block of body.slice(0, 6)) {
    if (block.func === "heading") {
      if (block.level === 1 && comparable(inlineText(block.body)) === key) candidates.push(block);
      break;
    }
    if (block.func === "par" && inlineText(block.body).length > 128) break;
    if (block.func === "q.section") {
      const heading = block.body[0];
      if (heading?.func === "heading" && heading.level === 1 && comparable(inlineText(heading.body)) === key) candidates.push(heading);
      break;
    }
  }
  const heading = candidates[0];
  if (heading) {
    c.doc.meta.titleNode = heading.id;
    c.assess(c.doc.meta.id, "title-node", "html.matches-capture-title", c.loc("root"));
    c.rulesApplied.add("generic.bind-page-title");
  }
}

export function contentFromTree(input: HtmlInput, tree?: Root) {
  const c = new Context(input);
  const root = parseSource(c, tree);
  const body = flow(root.children, "root", c);
  c.resolveAnchors(body);
  bindTitle(c, body);
  if (body.length) c.record(c.loc("root"), body.map((n) => n.id));
  return { document: c.finish(body, input.outputBudgetErrorCode), rulesApplied: [...c.rulesApplied] };
}

export function contentFromHtml(input: HtmlInput) {
  return contentFromTree(input);
}

export function contentFromText(value: string, input: Partial<SourceInput> & {
  maxOutputBytes: number; outputBudgetErrorCode: string;
}): ContentDocument {
  const budget = new Utf8Budget(input.maxOutputBytes, input.outputBudgetErrorCode);
  const c = new ContentDraft({ ...input, raw: input.raw ?? value, kind: input.kind ?? "plain" });
  const body: Block[] = [];
  for (const part of value.split(/\r?\n\s*\r?\n/u)) {
    if (!part.trim()) continue;
    const id = c.id();
    body.push({ id, func: "par", body: [c.text(budget.consumeString(part))] });
  }
  if (body.length) c.record({ kind: "path", path: "text" }, body.map((n) => n.id));
  return c.finish(body, input.outputBudgetErrorCode);
}
