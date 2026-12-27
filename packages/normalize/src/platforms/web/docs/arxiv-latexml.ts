import { compileDeclarativeRecipe, squeeze } from "../../recipe-compiler";
import type { ArticlePlatformExtractor } from "../../types";

const RAW_TEX_SPACING_RE =
  /\\(?:vskip|hskip|vspace|hspace|kern|mkern|mskip|smallskip|medskip|bigskip|vfill|hfill|noindent|centering)\b(?:\s*\*?\s*(?:\{[^}]*\}|[-+]?\d*(?:\.\d+)?\s*(?:pt|em|ex|mm|cm|in|bp|sp|pc|dd|cc|mu|fil{1,3})))?/gu;

const ORDERED_LIST_TAG_RE = /^\(?[0-9a-zA-Z]{1,4}\)?[.)]?$/u;
const UNORDERED_LIST_TAG_RE = /^[•◦▪▫–—\-*·∙]$/u;
const NUMERIC_BIB_TAG_RE = /^\[?\d+\]?\.?$/u;

function stripRawTexSpacing(value: string): string {
  return squeeze(value.replace(RAW_TEX_SPACING_RE, ""));
}

function cleanAuthorName(el: Element): string {
  const clone = el.cloneNode(true) as Element;
  clone
    .querySelectorAll(".ltx_note, .ltx_tag, .ltx_author_notes, .ltx_role_affiliation, sup")
    .forEach((n) => n.remove());
  const chunks: string[] = [];
  for (const node of Array.from(clone.childNodes)) {
    if (node.nodeType === 1 && (node as Element).tagName.toLowerCase() === "br") break;
    chunks.push(node.textContent ?? "");
  }
  return squeeze(chunks.join(""));
}

function extractLatexmlAuthors(document: Document): string | undefined {
  const names = Array.from(document.querySelectorAll(".ltx_authors .ltx_personname"))
    .map(cleanAuthorName)
    .filter(Boolean);
  return names.length > 0 ? names.slice(0, 8).join(", ") : undefined;
}

function displayEquation(doc: Document, tex: string, tag: string, anchor?: string, original?: Element): Element {
  const div = doc.createElement("div");
  div.setAttribute("class", "math display");
  if (anchor) div.setAttribute("id", anchor);
  // A table's equation number belongs to the occurrence, not the TeX
  // encoding. Keeping it separate also leaves room for it in narrow columns.
  if (tag && !/\\tag\*?\s*\{/u.test(tex)) div.setAttribute("data-equation-number", tag);
  const math = original ? original.cloneNode(true) as Element : doc.createElement("math");
  math.setAttribute("display", "block");
  if (!original) {
    const semantics = doc.createElement("semantics");
    const ann = doc.createElement("annotation");
    ann.setAttribute("encoding", "application/x-tex");
    ann.textContent = tex;
    semantics.appendChild(ann);
    math.appendChild(semantics);
  }
  div.appendChild(math);
  return div;
}

function extractRowEquation(row: Element, fallbackAnchor?: string) {
  const tagEl = row.querySelector(".ltx_eqn_eqno .ltx_tag_equation, .ltx_eqn_eqno .ltx_tag_equationgroup") ??
    row.querySelector(".ltx_tag_equation, .ltx_tag_equationgroup");
  const tag = squeeze(tagEl?.textContent);
  const anchor = row.getAttribute("id") || fallbackAnchor || undefined;

  const texParts: string[] = [];
  const mathEls: Element[] = [];
  let completeTex = true;
  for (const cell of Array.from(row.children)) {
    const tag = cell.tagName.toLowerCase();
    if (tag !== "td" && tag !== "th") continue;
    if (cell.classList.contains("ltx_eqn_eqno")) continue;
    const cellMaths = Array.from(cell.querySelectorAll("math"));
    if (cellMaths.length === 0) continue;
    const cellTexParts: string[] = [];
    for (const m of cellMaths) {
      mathEls.push(m);
      const ann = m.querySelector("annotation[encoding*='tex'], annotation[encoding*='TeX']");
      const raw = (ann?.textContent ?? "").trim().replace(/^\\displaystyle\s*/u, "");
      if (raw) cellTexParts.push(raw);
      else completeTex = false;
    }
    if (cellTexParts.length > 0) {
      texParts.push(cellTexParts.join(" "));
    }
  }
  return { anchor, tag, texParts, mathEls, completeTex: completeTex && texParts.length > 0 };
}

function displayRow(doc: Document, row: ReturnType<typeof extractRowEquation>, aligned: boolean) {
  const { mathEls, texParts, anchor, tag } = row;
  // A single MathML tree already contains the original presentation and
  // all of its annotations. Rebuilding it from TeX discards that information.
  if (mathEls.length === 1) return displayEquation(doc, texParts[0] ?? "", tag, anchor, mathEls[0]);
  if (row.completeTex) {
    const tex = aligned ? "\\begin{aligned}" + texParts.join(" & ") + "\\end{aligned}" : texParts.join(" \\quad ");
    return displayEquation(doc, tex, tag, anchor);
  }
  const wrap = doc.createElement("div");
  if (anchor) wrap.id = anchor;
  mathEls.forEach((math, index) => {
    wrap.appendChild(displayEquation(doc, "", index === mathEls.length - 1 ? tag : "", undefined, math));
  });
  return wrap;
}

function unwrapEquationTables(root: Element, doc: Document): void {
  const tables = Array.from(
    root.querySelectorAll("table.ltx_eqn_table, table.ltx_equation, table.ltx_equationgroup"),
  );
  for (const table of tables) {
    // Nested equation tables can appear inside a group; only handle outermost ones first.
    if (table.parentElement?.closest("table.ltx_eqn_table, table.ltx_equation, table.ltx_equationgroup")) {
      continue;
    }
    const tableAnchor = table.getAttribute("id") || undefined;
    const rows = Array.from(table.querySelectorAll("tr")).filter((tr) =>
      Boolean(tr.querySelector("math, .ltx_Math")),
    );
    if (rows.length === 0) continue;

    const extracted = rows.map((row, idx) =>
      extractRowEquation(row, idx === 0 ? tableAnchor : undefined),
    );
    const taggedRows = extracted.filter((r) => r.tag.length > 0);
    const allHaveTex = extracted.every((r) => r.completeTex);

    if (rows.length === 1) {
      const only = extracted[0]!;
      if (only.mathEls.length) table.replaceWith(displayRow(doc, { ...only, anchor: tableAnchor || only.anchor }, false));
      continue;
    }

    // Multi-row equationgroup: combine into aligned block when 0 or 1 shared tag, else one block per row.
    if (allHaveTex && taggedRows.length <= 1) {
      const alignRows = extracted.map((r) =>
        r.texParts.length > 1 ? r.texParts.join(" & ") : r.texParts[0]!,
      );
      const sharedTag = taggedRows[0]?.tag ?? "";
      const body = `\\begin{aligned}${alignRows.join(" \\\\ ")}\\end{aligned}`;
      table.replaceWith(displayEquation(doc, body, sharedTag, tableAnchor));
      continue;
    }

    const fragment = doc.createDocumentFragment();
    if (tableAnchor && extracted[0]?.anchor !== tableAnchor) {
      const sec = doc.createElement("section");
      sec.setAttribute("id", tableAnchor);
      fragment.appendChild(sec);
    }
    for (const row of extracted) {
      if (row.mathEls.length) fragment.appendChild(displayRow(doc, row, true));
    }
    table.replaceWith(fragment);
  }
}

// LaTeXML draws a frame around some text boxes as an SVG. Recover the
// minipage's paragraphs as text before the SVG is dropped. Never transplant
// foreignObject markup, and leave multi-label graphics to the normal filter.
function extractFramedText(root: Element, doc: Document): void {
  for (const picture of Array.from(root.querySelectorAll("svg.ltx_picture"))) {
    const objects = picture.querySelectorAll("foreignObject, foreignobject");
    if (objects.length !== 1) continue;
    const boxes = objects[0]!.querySelectorAll(".ltx_foreignobject_content .ltx_minipage");
    if (boxes.length !== 1) continue;
    const box = boxes[0]!.cloneNode(true) as Element;
    box.querySelectorAll("script, style, template, noscript, iframe, object, embed, svg, [hidden], [aria-hidden=true]")
      .forEach((el) => el.remove());
    const block = doc.createElement("div");
    if (picture.id) block.id = picture.id;
    for (const line of Array.from(box.querySelectorAll(":scope > .ltx_p"))) {
      line.querySelectorAll("br").forEach((br) => br.replaceWith(doc.createTextNode(" ")));
      const text = squeeze(line.textContent);
      if (!text) continue;
      const p = doc.createElement("p");
      if (line.id) p.id = line.id;
      p.textContent = text;
      block.appendChild(p);
    }
    if (block.childElementCount) picture.replaceWith(block);
  }
}

function extractInlineFootnotes(root: Element, doc: Document): void {
  const notes = Array.from(root.querySelectorAll(".ltx_note"));
  if (notes.length === 0) return;

  const definitions: Element[] = [];
  let seq = 0;

  for (const note of notes) {
    if (!note.parentNode || !root.contains(note)) continue;
    const contentEl = note.querySelector(".ltx_note_content") ?? note.querySelector(".ltx_note_outer");
    if (!contentEl) {
      note.remove();
      continue;
    }

    const clone = contentEl.cloneNode(true) as Element;
    clone.querySelectorAll(".ltx_note_mark, .ltx_tag_note, .ltx_note_type").forEach((n) => n.remove());
    const cleanedText = squeeze(clone.textContent);
    if (
      !cleanedText ||
      (note.classList.contains("ltx_role_footnotemark") && /^footnotemark:\s*\d*$/iu.test(cleanedText))
    ) {
      note.remove();
      continue;
    }

    seq += 1;
    const rawMark = squeeze(note.querySelector(".ltx_note_mark")?.textContent);
    const label = rawMark && rawMark.length <= 8 ? rawMark : String(seq);
    // Other references can point at the original inline note. Moving its body
    // to the end must not orphan those links or change its source identifier.
    const id = note.id || contentEl.id || `fn-ltx-${seq}`;

    const sup = doc.createElement("sup");
    const link = doc.createElement("a");
    link.setAttribute("role", "doc-noteref");
    link.setAttribute("href", `#${encodeURIComponent(id)}`);
    link.textContent = label;
    sup.appendChild(link);
    note.replaceWith(sup);

    const li = doc.createElement("li");
    li.setAttribute("id", id);
    while (clone.firstChild) {
      li.appendChild(clone.firstChild);
    }
    definitions.push(li);
  }

  if (definitions.length > 0) {
    const existing = root.querySelector("section.footnotes[role='doc-endnotes'] > ol");
    if (existing) {
      for (const li of definitions) existing.appendChild(li);
    } else {
      const section = doc.createElement("section");
      section.setAttribute("class", "footnotes");
      section.setAttribute("role", "doc-endnotes");
      const ol = doc.createElement("ol");
      for (const li of definitions) ol.appendChild(li);
      section.appendChild(ol);
      root.appendChild(section);
    }
  }
}

function unwrapDivParaChildren(li: Element): void {
  for (const child of Array.from(li.children)) {
    if (child.tagName.toLowerCase() === "div" && child.classList.contains("ltx_para")) {
      const parent = child.parentNode;
      if (!parent) continue;
      while (child.firstChild) {
        parent.insertBefore(child.firstChild, child);
      }
      child.remove();
    }
  }
}

function cleanListsAndBibliography(root: Element, doc: Document): void {
  for (const list of Array.from(root.querySelectorAll("ol.ltx_enumerate, ul.ltx_itemize"))) {
    if (list.closest(".ltx_float_algorithm, .ltx_algorithm")) continue;
    const isOrdered = list.tagName.toLowerCase() === "ol";
    const markerRe = isOrdered ? ORDERED_LIST_TAG_RE : UNORDERED_LIST_TAG_RE;
    for (const li of Array.from(list.children)) {
      if (li.tagName.toLowerCase() !== "li") continue;
      const tagSpan = li.querySelector(":scope > span.ltx_tag_item, :scope > span.ltx_tag");
      if (tagSpan) {
        const tagText = squeeze(tagSpan.textContent);
        if (!tagText || markerRe.test(tagText)) {
          tagSpan.remove();
        }
      }
      unwrapDivParaChildren(li);
    }
  }

  for (const bib of Array.from(root.querySelectorAll("ul.ltx_biblist"))) {
    const items = Array.from(bib.children).filter((el) => el.tagName.toLowerCase() === "li");
    if (items.length === 0) continue;

    for (const li of items) {
      const blocks = Array.from(li.querySelectorAll(":scope > span.ltx_bibblock"));
      for (let i = 0; i < blocks.length - 1; i += 1) {
        const block = blocks[i]!;
        if (!block.nextSibling || block.nextSibling.nodeType !== 3 || !/\s$/u.test(block.textContent ?? "")) {
          block.after(doc.createTextNode(" "));
        }
      }
    }

    const numericCount = items.filter((li) => {
      const tag = squeeze(li.querySelector(":scope > span.ltx_tag_bibitem")?.textContent);
      return NUMERIC_BIB_TAG_RE.test(tag);
    }).length;

    if (numericCount === items.length || (items.length >= 2 && numericCount >= items.length - 1)) {
      for (const li of items) {
        li.querySelector(":scope > span.ltx_tag_bibitem")?.remove();
      }
      const ol = doc.createElement("ol");
      ol.setAttribute("class", "ltx_biblist");
      while (bib.firstChild) {
        ol.appendChild(bib.firstChild);
      }
      bib.replaceWith(ol);
    }
  }
}

function unwrapTransformedWrappers(root: Element): void {
  const wrappers = Array.from(
    root.querySelectorAll(".ltx_transformed_outer, .ltx_transformed_inner"),
  ).reverse();
  for (const wrapper of wrappers) {
    const parent = wrapper.parentNode;
    if (!parent) continue;
    while (wrapper.firstChild) {
      parent.insertBefore(wrapper.firstChild, wrapper);
    }
    wrapper.remove();
  }
}

function normalizeInlineFormatting(root: Element, doc: Document): void {
  const spans = Array.from(
    root.querySelectorAll(
      "span.ltx_font_bold, span.ltx_font_italic, span.ltx_emph, span.ltx_underline, span.ltx_font_typewriter",
    ),
  ).reverse();
  for (const span of spans) {
    if (!span.parentNode) continue;
    if (span.closest("math, pre, code")) continue;
    if (span.querySelector("div, p, table, figure, ul, ol, pre, blockquote, section, h1, h2, h3, h4, h5, h6")) {
      continue;
    }
    const tags: string[] = [];
    if (span.classList.contains("ltx_font_bold") && !span.closest("strong, b, h1, h2, h3, h4, h5, h6")) {
      tags.push("strong");
    }
    if (
      (span.classList.contains("ltx_font_italic") || span.classList.contains("ltx_emph")) &&
      !span.closest("em, i")
    ) {
      tags.push("em");
    }
    if (span.classList.contains("ltx_underline") && !span.closest("ins, u")) {
      tags.push("ins");
    }
    if (
      span.classList.contains("ltx_font_typewriter") &&
      !span.closest("code, pre") &&
      span.children.length === 0
    ) {
      tags.push("code");
    }
    if (tags.length === 0) continue;

    let outermost: Element | undefined;
    let innermost: Element | undefined;
    for (const tag of tags) {
      const el = doc.createElement(tag);
      if (!outermost) outermost = el;
      if (innermost) innermost.appendChild(el);
      innermost = el;
    }
    const id = span.getAttribute("id");
    if (id) outermost!.setAttribute("id", id);
    while (span.firstChild) {
      innermost!.appendChild(span.firstChild);
    }
    span.replaceWith(outermost!);
  }
}

const INDENT_SPACE_EM: Record<string, number> = {
  "\u2003": 1.0,
  "\u2002": 0.5,
  "\u00A0": 0.5,
  "\u2007": 0.5,
  "\u2008": 0.5,
  "\u2004": 0.333,
  "\u2005": 0.25,
  "\u2006": 0.167,
  "\u2009": 0.2,
  "\u200A": 0.1,
  "\u3000": 1.0,
  "\t": 2.0,
};

function consumeLeadingIndent(node: Node): { em: number; done: boolean } {
  let em = 0;
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      const text = child.textContent ?? "";
      let i = 0;
      let sawTypographic = false;
      while (i < text.length) {
        const ch = text[i]!;
        if (ch === " " || ch === "\n" || ch === "\r") {
          i += 1;
          continue;
        }
        const width = INDENT_SPACE_EM[ch];
        if (width !== undefined) {
          em += width;
          sawTypographic = true;
          i += 1;
          continue;
        }
        if (sawTypographic) {
          child.textContent = text.slice(i);
        }
        return { em, done: true };
      }
      if (sawTypographic) {
        child.textContent = "";
      }
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as Element;
    if (el.tagName.toLowerCase() === "span") {
      const sub = consumeLeadingIndent(el);
      em += sub.em;
      if (!el.textContent && el.children.length === 0) {
        el.remove();
      }
      if (sub.done) return { em, done: true };
      continue;
    }
    return { em, done: true };
  }
  return { em, done: false };
}

const ALGORITHM_LINENO_RE = /^\d{1,4}[:.)]?$/u;
const ALGORITHM_PUNCT_LINENO_RE = /^\d{1,4}[:.)]$/u;
const CSS_LEFT_INDENT_RE = /(?:^|;)\s*(?:padding|margin)-left\s*:\s*([0-9]*\.?[0-9]+)\s*(em|rem|ex|pt|px)\b/giu;

function leadingCssIndentEm(el: Element): number {
  const style = el.getAttribute("style");
  if (!style) return 0;
  let total = 0;
  CSS_LEFT_INDENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CSS_LEFT_INDENT_RE.exec(style)) !== null) {
    const value = Number.parseFloat(match[1]!);
    if (!Number.isFinite(value) || value <= 0) continue;
    const unit = match[2]!.toLowerCase();
    if (unit === "em" || unit === "rem") total += value;
    else if (unit === "ex") total += value * 0.5;
    else if (unit === "pt") total += value / 10;
    else if (unit === "px") total += value / 14;
  }
  return total;
}

function ancestorCssIndentEm(el: Element, stopAt: Element): number {
  let total = 0;
  let cursor: Element | null = el;
  while (cursor && cursor !== stopAt) {
    total += leadingCssIndentEm(cursor);
    cursor = cursor.parentElement;
  }
  return total;
}

function extractLeadingAlgorithmNumber(lineEl: Element): string {
  const tagEl = lineEl.querySelector(":scope > .ltx_tag_listingline, :scope > .ltx_tag_item, :scope > .ltx_tag");
  if (tagEl) {
    const num = squeeze(tagEl.textContent);
    tagEl.remove();
    return num;
  }
  for (const child of Array.from(lineEl.childNodes)) {
    if (child.nodeType === 3) {
      if (squeeze(child.textContent)) break;
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as Element;
    if (el.tagName.toLowerCase() === "span" && el.classList.contains("ltx_text")) {
      const text = squeeze(el.textContent);
      if (!text) continue;
      if (ALGORITHM_PUNCT_LINENO_RE.test(text)) {
        el.remove();
        return text;
      }
    }
    break;
  }
  return "";
}

type PreparedAlgorithmLine = { clone: Element; em: number; number: string };

function extractAlgorithmLinesFromLists(container: Element, doc: Document): PreparedAlgorithmLine[] {
  const prepared: PreparedAlgorithmLine[] = [];
  const walkList = (list: Element, depth: number) => {
    for (const child of Array.from(list.children)) {
      if (child.tagName.toLowerCase() !== "li") continue;
      const clone = child.cloneNode(true) as Element;
      for (const nested of Array.from(clone.querySelectorAll("ol, ul"))) {
        nested.remove();
      }
      const tagEl = clone.querySelector(":scope > .ltx_tag_item, :scope > .ltx_tag_listingline");
      const number = squeeze(tagEl?.textContent);
      tagEl?.remove();
      const { em: spaceEm } = consumeLeadingIndent(clone);
      const wrap = doc.createElement("div");
      while (clone.firstChild) wrap.appendChild(clone.firstChild);
      prepared.push({ clone: wrap, em: depth * 1.5 + spaceEm, number });
      for (const nested of Array.from(child.children)) {
        const tag = nested.tagName.toLowerCase();
        if (tag === "ol" || tag === "ul") walkList(nested, depth + 1);
      }
    }
  };
  for (const list of Array.from(container.querySelectorAll("ol, ul"))) {
    if (list.parentElement?.closest("ol, ul")) continue;
    walkList(list, 0);
  }
  return prepared;
}

function extractAlgorithmLinesFromTable(container: Element, doc: Document): PreparedAlgorithmLine[] {
  const tables = Array.from(container.querySelectorAll("table.ltx_tabular, table")).filter(
    (t) => !t.parentElement?.closest("table") && !t.querySelector(":scope > thead"),
  );
  if (tables.length !== 1) return [];
  const table = tables[0]!;
  const rows = Array.from(table.querySelectorAll("tr")).filter((tr) => tr.closest("table") === table);
  if (rows.length === 0) return [];
  const directCells = (tr: Element) =>
    Array.from(tr.children).filter((c) => {
      const tag = c.tagName.toLowerCase();
      return tag === "td" || tag === "th";
    });
  if (rows.some((tr) => directCells(tr).length > 2)) return [];

  const prepared: PreparedAlgorithmLine[] = [];
  for (const tr of rows) {
    const cells = directCells(tr);
    if (cells.length === 0) continue;
    let number = "";
    const contentDiv = doc.createElement("div");
    let cssEm = 0;
    if (cells.length === 2 && ALGORITHM_LINENO_RE.test(squeeze(cells[0]!.textContent))) {
      number = squeeze(cells[0]!.textContent);
      const cellClone = cells[1]!.cloneNode(true) as Element;
      cssEm = leadingCssIndentEm(cells[1]!);
      while (cellClone.firstChild) contentDiv.appendChild(cellClone.firstChild);
    } else {
      cells.forEach((cell, idx) => {
        if (idx > 0 && contentDiv.childNodes.length > 0) {
          contentDiv.appendChild(doc.createTextNode(" "));
        }
        if (idx === 0) cssEm = leadingCssIndentEm(cell);
        const cellClone = cell.cloneNode(true) as Element;
        while (cellClone.firstChild) contentDiv.appendChild(cellClone.firstChild);
      });
    }
    const { em: spaceEm } = consumeLeadingIndent(contentDiv);
    prepared.push({ clone: contentDiv, em: cssEm + spaceEm, number });
  }
  return prepared;
}

function extractAlgorithmLinesFromParagraphs(container: Element, doc: Document): PreparedAlgorithmLine[] {
  const candidates = Array.from(container.querySelectorAll("div.ltx_line, p, .ltx_p")).filter(
    (el) =>
      !el.closest("figcaption") &&
      !el.querySelector("div.ltx_line, p, .ltx_p"),
  );
  const prepared: PreparedAlgorithmLine[] = [];
  for (const block of candidates) {
    const baseCssEm = ancestorCssIndentEm(block, container);
    const segments: Node[][] = [[]];
    for (const child of Array.from(block.childNodes)) {
      if (child.nodeType === 1 && (child as Element).tagName.toLowerCase() === "br") {
        segments.push([]);
      } else {
        segments[segments.length - 1]!.push(child.cloneNode(true));
      }
    }
    for (const segment of segments) {
      if (segment.length === 0) continue;
      const lineEl = doc.createElement("div");
      for (const node of segment) lineEl.appendChild(node);
      const number = extractLeadingAlgorithmNumber(lineEl);
      const { em: spaceEm } = consumeLeadingIndent(lineEl);
      prepared.push({ clone: lineEl, em: baseCssEm + spaceEm, number });
    }
  }
  return prepared;
}

function cleanAlgorithms(root: Element, doc: Document): void {
  const candidates: Element[] = [];
  for (const fig of Array.from(root.querySelectorAll("figure.ltx_float_algorithm, figure.ltx_float"))) {
    if (
      (fig.classList.contains("ltx_float_algorithm") && !fig.querySelector("img")) ||
      (fig.querySelector(".ltx_listingline") && !fig.querySelector("img, table.ltx_tabular"))
    ) {
      candidates.push(fig);
    }
  }
  for (const alg of Array.from(root.querySelectorAll("div.ltx_algorithm, section.ltx_algorithm"))) {
    if (candidates.some((container) => container.contains(alg))) continue;
    if (!alg.querySelector("img")) {
      candidates.push(alg);
    }
  }
  for (const listing of Array.from(root.querySelectorAll("div.ltx_listing"))) {
    if (candidates.some((container) => container.contains(listing))) continue;
    if (
      listing.querySelectorAll(".ltx_listingline").length >= 2 &&
      !listing.querySelector("img, table.ltx_tabular")
    ) {
      candidates.push(listing);
    }
  }

  for (const container of candidates) {
    if (!container.parentNode) continue;
    const rawLines = Array.from(container.querySelectorAll(".ltx_listingline"));
    let prepared: PreparedAlgorithmLine[] = [];

    if (rawLines.length > 0) {
      prepared = rawLines.map((line) => {
        const clone = line.cloneNode(true) as Element;
        const tagEl = clone.querySelector(":scope > .ltx_tag_listingline");
        const number = squeeze(tagEl?.textContent);
        tagEl?.remove();
        const { em } = consumeLeadingIndent(clone);
        return { clone, em, number };
      });
    } else if (
      (container.classList.contains("ltx_float_algorithm") ||
        container.classList.contains("ltx_algorithm")) &&
      !container.querySelector("img")
    ) {
      if (container.querySelector("ol, ul")) {
        prepared = extractAlgorithmLinesFromLists(container, doc);
      }
      if (prepared.length === 0 && container.querySelector("table.ltx_tabular, table")) {
        prepared = extractAlgorithmLinesFromTable(container, doc);
      }
      if (prepared.length === 0) {
        prepared = extractAlgorithmLinesFromParagraphs(container, doc);
      }
    } else {
      continue;
    }

    const nonEmpty = prepared.filter((entry) => entry.number.length > 0 || squeeze(entry.clone.textContent).length > 0 || Boolean(entry.clone.querySelector("math, img")));
    if (nonEmpty.length === 0) continue;

    const ems = nonEmpty.map((entry) => entry.em);
    const minEm = Math.min(...ems);
    const deltas = ems.map((e) => Math.max(0, e - minEm));
    const positiveDeltas = deltas.filter((d) => d >= 0.4);
    const step = positiveDeltas.length > 0 ? Math.min(2.5, Math.max(0.8, Math.min(...positiveDeltas))) : 1.5;

    const figure = doc.createElement("figure");
    figure.setAttribute("data-reader-algorithm", "");
    const id = container.getAttribute("id");
    if (id) figure.setAttribute("id", id);

    if (container.tagName.toLowerCase() === "figure") {
      const captionEl = Array.from(container.children).find(
        (c) => c.tagName.toLowerCase() === "figcaption",
      );
      if (captionEl && squeeze(captionEl.textContent)) {
        const caption = doc.createElement("figcaption");
        while (captionEl.firstChild) {
          caption.appendChild(captionEl.firstChild);
        }
        figure.appendChild(caption);
      }
    }

    nonEmpty.forEach((entry, idx) => {
      const delta = deltas[idx]!;
      const indent = delta < 0.4 ? 0 : Math.min(12, Math.max(1, Math.round(delta / step)));
      const lineDiv = doc.createElement("div");
      lineDiv.setAttribute("data-algorithm-line", "");
      lineDiv.setAttribute("data-indent", String(indent));
      if (entry.number) lineDiv.setAttribute("data-line", entry.number);
      while (entry.clone.firstChild) {
        lineDiv.appendChild(entry.clone.firstChild);
      }
      figure.appendChild(lineDiv);
    });

    container.replaceWith(figure);
  }
}

function directRowCells(tr: Element): Element[] {
  return Array.from(tr.children).filter((c) => {
    const tag = c.tagName.toLowerCase();
    return tag === "td" || tag === "th";
  });
}

function rowHasFullTopRule(tr: Element): boolean {
  const cells = directRowCells(tr);
  return (
    cells.length > 0 &&
    cells.every(
      (c) => c.classList.contains("ltx_border_t") || c.classList.contains("ltx_border_tt"),
    )
  );
}

function rowHasFullBottomRule(tr: Element): boolean {
  const cells = directRowCells(tr);
  return (
    cells.length > 0 &&
    cells.every(
      (c) => c.classList.contains("ltx_border_b") || c.classList.contains("ltx_border_bb"),
    )
  );
}

function rowHasColumnHeaderCells(tr: Element): boolean {
  const cells = directRowCells(tr);
  const hasColHeader = cells.some(
    (c) => c.tagName.toLowerCase() === "th" && c.classList.contains("ltx_th_column"),
  );
  if (!hasColHeader) return false;
  return cells.every((c) => {
    const isTh = c.tagName.toLowerCase() === "th";
    if (isTh && c.classList.contains("ltx_th_column")) return true;
    const text = squeeze(c.textContent);
    if (!text && !c.querySelector("math, img")) return true;
    return isTh || Boolean(c.querySelector("strong, b, .ltx_font_bold"));
  });
}

function normalizeLatexmlTable(table: Element, doc: Document): void {
  for (const cell of Array.from(table.querySelectorAll("td, th"))) {
    if (!cell.hasAttribute("align")) {
      if (cell.classList.contains("ltx_align_right")) cell.setAttribute("align", "right");
      else if (cell.classList.contains("ltx_align_center")) cell.setAttribute("align", "center");
      else if (cell.classList.contains("ltx_align_left")) cell.setAttribute("align", "left");
    }
  }

  if (!table.querySelector(":scope > thead")) {
    const firstBody = Array.from(table.children).find((c) => c.tagName.toLowerCase() === "tbody");
    const rowHost = firstBody ?? table;
    const rows = Array.from(rowHost.children).filter((c) => c.tagName.toLowerCase() === "tr");
    if (rows.length >= 2) {
      const limit = Math.min(3, rows.length - 1);
      let splitAt = -1;
      // Case 1: booktabs top rule on row 0, separated by a top rule on row k or bottom rule on row k - 1.
      if (rowHasFullTopRule(rows[0]!)) {
        for (let k = 1; k <= limit; k += 1) {
          if (rowHasFullTopRule(rows[k]!) || rowHasFullBottomRule(rows[k - 1]!)) {
            splitAt = k;
            break;
          }
        }
      }
      // Case 2: single horizontal rule separating row 0 from the body (no top rule on row 0).
      if (
        splitAt <= 0 &&
        !rowHasFullTopRule(rows[0]!) &&
        (rowHasFullTopRule(rows[1]!) || rowHasFullBottomRule(rows[0]!))
      ) {
        const looksLikeHeader =
          rows.length > 2
            ? rows.slice(2).some((r) => !rowHasFullTopRule(r) && !rowHasFullBottomRule(r))
            : Boolean(rows[0]!.querySelector("th, strong, b, .ltx_font_bold"));
        if (looksLikeHeader) splitAt = 1;
      }
      // Case 3: LaTeXML emitted tbody rows with th.ltx_th_column cells.
      if (splitAt <= 0 && rowHasColumnHeaderCells(rows[0]!)) {
        let count = 0;
        while (count < limit && rowHasColumnHeaderCells(rows[count]!)) {
          count += 1;
        }
        if (count > 0) splitAt = count;
      }
      if (splitAt > 0) {
        const headerRows = rows.slice(0, splitAt);
        const hasText = headerRows.some((tr) => squeeze(tr.textContent).length > 0);
        if (hasText) {
          const thead = doc.createElement("thead");
          for (const tr of headerRows) {
            for (const cell of Array.from(tr.children)) {
              if (cell.tagName.toLowerCase() === "td") {
                const th = doc.createElement("th");
                for (const attr of ["id", "class", "align", "colspan", "rowspan"]) {
                  const value = cell.getAttribute(attr);
                  if (value !== null) th.setAttribute(attr, value);
                }
                while (cell.firstChild) th.appendChild(cell.firstChild);
                cell.replaceWith(th);
              }
            }
            thead.appendChild(tr);
          }
          if (firstBody) table.insertBefore(thead, firstBody);
          else table.prepend(thead);
        }
      }
    }
  }

  for (const th of Array.from(table.querySelectorAll(":scope > thead th"))) {
    if (!th.hasAttribute("scope")) {
      const colspan = Number(th.getAttribute("colspan")) || 1;
      th.setAttribute("scope", colspan > 1 ? "colgroup" : "col");
    }
  }
  for (const th of Array.from(table.querySelectorAll(":scope > tbody th"))) {
    if (
      th.classList.contains("ltx_th_row") &&
      !th.classList.contains("ltx_th_column") &&
      !th.hasAttribute("scope")
    ) {
      th.setAttribute("scope", "row");
    }
  }
}

function cleanFiguresAndTables(root: Element, doc: Document): void {
  // Unwrap multi-panel subfigures so each panel keeps its (a)/(b) figcaption intact.
  for (const fig of Array.from(root.querySelectorAll("figure.ltx_figure"))) {
    const panels = Array.from(fig.querySelectorAll(":scope figure.ltx_figure_panel")).filter(
      (p) => p !== fig,
    );
    if (panels.length === 0) continue;

    const section = doc.createElement("section");
    const id = fig.getAttribute("id");
    if (id) section.setAttribute("id", id);

    const outerCaption = Array.from(fig.children).find(
      (c) => c.tagName.toLowerCase() === "figcaption",
    );
    for (const panel of panels) {
      panel.classList?.remove("ltx_figure_panel");
      section.appendChild(panel.cloneNode(true));
    }
    if (outerCaption) {
      const p = doc.createElement("p");
      const em = doc.createElement("em");
      while (outerCaption.firstChild) {
        em.appendChild(outerCaption.firstChild);
      }
      if (squeeze(em.textContent)) {
        p.appendChild(em);
        section.appendChild(p);
      }
    }
    fig.replaceWith(section);
  }

  // Strip LaTeXML 2-column print-point width/height caps (e.g. width="234" height="180") on figures
  // so figures render cleanly up to the reading column width instead of tiny thumbnails.
  for (const graphic of Array.from(
    root.querySelectorAll("figure.ltx_figure img.ltx_graphics, figure.ltx_figure object.ltx_graphics"),
  )) {
    const w = Number.parseFloat(graphic.getAttribute("width") ?? "");
    const h = Number.parseFloat(graphic.getAttribute("height") ?? "");
    if (Math.max(Number.isFinite(w) ? w : 0, Number.isFinite(h) ? h : 0) >= 80) {
      graphic.removeAttribute("width");
      graphic.removeAttribute("height");
      graphic.removeAttribute("data-max-display-width");
    }
  }

  // Flatten nested <table> elements inside table.ltx_tabular cells (e.g. \makecell or nested tabular)
  // innermost-first so layout-table unwrapping never tears apart the outer data table.
  const nestedTables = Array.from(root.querySelectorAll("table.ltx_tabular table")).reverse();
  for (const inner of nestedTables) {
    if (!inner.parentNode || !inner.parentElement?.closest("table.ltx_tabular")) continue;
    const rows = Array.from(inner.querySelectorAll("tr")).filter((tr) => tr.closest("table") === inner);
    const wrap = doc.createElement("div");
    for (const tr of rows) {
      const lineDiv = doc.createElement("div");
      const cells = directRowCells(tr);
      cells.forEach((cell, idx) => {
        if (idx > 0 && lineDiv.childNodes.length > 0) {
          lineDiv.appendChild(doc.createTextNode(" "));
        }
        while (cell.firstChild) {
          lineDiv.appendChild(cell.firstChild);
        }
      });
      if (squeeze(lineDiv.textContent) || lineDiv.querySelector("math, img")) {
        wrap.appendChild(lineDiv);
      }
    }
    inner.replaceWith(wrap);
  }

  for (const table of Array.from(root.querySelectorAll("table.ltx_tabular"))) {
    normalizeLatexmlTable(table, doc);
  }

  const findAdjacentStandaloneTable = (sibling: Element | null): Element | undefined => {
    if (!sibling) return undefined;
    const tag = sibling.tagName.toLowerCase();
    if (tag === "table") {
      return sibling.querySelector(":scope > caption") ? undefined : sibling;
    }
    if (tag === "div" || tag === "section") {
      if (sibling.querySelector("img, figure")) return undefined;
      const topTables = Array.from(sibling.querySelectorAll("table.ltx_tabular, table")).filter(
        (t) => !t.parentElement?.closest("table"),
      );
      if (topTables.length !== 1) return undefined;
      const table = topTables[0]!;
      if (table.querySelector(":scope > caption")) return undefined;
      const clone = sibling.cloneNode(true) as Element;
      clone.querySelectorAll("table").forEach((t) => t.remove());
      if (squeeze(clone.textContent).length >= 80) return undefined;
      return table;
    }
    return undefined;
  };

  // Handle LaTeXML figure.ltx_table wrappers (single caption -> <caption>, multi-table -> shared <p> + per-subtable captions,
  // and caption-only \captionof{table} figures paired with an adjacent standalone table).
  for (const figTable of Array.from(root.querySelectorAll("figure.ltx_table"))) {
    const tables = Array.from(figTable.querySelectorAll("table.ltx_tabular, table")).filter(
      (t) => !t.parentElement?.closest("table"),
    );
    const captionEl = Array.from(figTable.children).find(
      (c) => c.tagName.toLowerCase() === "figcaption",
    );
    if (tables.length === 0) {
      if (!captionEl || !squeeze(captionEl.textContent)) continue;
      const nextTable = findAdjacentStandaloneTable(figTable.nextElementSibling);
      const prevTable = nextTable ? undefined : findAdjacentStandaloneTable(figTable.previousElementSibling);
      const targetTable = nextTable ?? prevTable;
      const targetSibling = nextTable ? figTable.nextElementSibling : figTable.previousElementSibling;
      if (!targetTable || !targetSibling) continue;

      const caption = doc.createElement("caption");
      while (captionEl.firstChild) {
        caption.appendChild(captionEl.firstChild);
      }
      targetTable.prepend(caption);
      const section = doc.createElement("section");
      const id = figTable.getAttribute("id");
      if (id) section.setAttribute("id", id);
      targetSibling.replaceWith(section);
      section.appendChild(targetSibling);
      figTable.remove();
      continue;
    }
    if (tables.length === 1) {
      const table = tables[0]!;
      if (captionEl && !table.querySelector(":scope > caption")) {
        const caption = doc.createElement("caption");
        while (captionEl.firstChild) {
          caption.appendChild(captionEl.firstChild);
        }
        captionEl.remove();
        table.prepend(caption);
      }
    } else {
      if (captionEl) {
        const p = doc.createElement("p");
        while (captionEl.firstChild) {
          p.appendChild(captionEl.firstChild);
        }
        captionEl.replaceWith(p);
      }
      for (const table of tables) {
        if (table.querySelector(":scope > caption")) continue;
        const prev = table.previousElementSibling;
        if (prev && prev.tagName.toLowerCase() === "p") {
          const len = squeeze(prev.textContent).length;
          if (len >= 1 && len <= 120 && !prev.querySelector("table, img, figure")) {
            const caption = doc.createElement("caption");
            while (prev.firstChild) {
              caption.appendChild(prev.firstChild);
            }
            prev.remove();
            table.prepend(caption);
          }
        }
      }
    }
    const section = doc.createElement("section");
    const id = figTable.getAttribute("id");
    if (id) section.setAttribute("id", id);
    while (figTable.firstChild) {
      section.appendChild(figTable.firstChild);
    }
    figTable.replaceWith(section);
  }
}

function mergeRuninHeadings(root: Element, doc: Document): void {
  for (const heading of Array.from(root.querySelectorAll(".ltx_title.ltx_runin"))) {
    const text = squeeze(heading.textContent);
    if (!text) {
      heading.remove();
      continue;
    }
    let next = heading.nextElementSibling;
    if (next && next.tagName.toLowerCase() === "div" && next.classList.contains("ltx_para")) {
      next = next.querySelector("p");
    }
    if (next && next.tagName.toLowerCase() === "p") {
      const strong = doc.createElement("strong");
      strong.textContent = `${text} `;
      next.prepend(strong);
      heading.remove();
    }
  }
}

export const arxivLatexmlAdapter: ArticlePlatformExtractor = {
  key: "arxiv-latexml",
  version: "1",
  apply({ document, source }) {
    if (!document.querySelector("article.ltx_document, .ltx_document")) return undefined;
    const byline = extractLatexmlAuthors(document);

    const recipe = compileDeclarativeRecipe({
      key: "arxiv-latexml",
      version: "1",
      match: () => true,
      rootSelectors: ["article.ltx_document", ".ltx_document"],
      metadataSelectors: {
        title: [".ltx_title_document"],
      },
      removeSelectors: [
        ".ltx_page_navbar",
        ".ltx_page_header",
        ".ltx_page_footer",
        ".ltx_authors",
        ".ltx_dates",
        ".ltx_TOC",
        ".ltx_page_logo",
        ".ar5iv-footer",
        ".ltx_role_newpage",
        ".ltx_ERROR",
        "button",
      ],
      transform(root, doc) {
        const titleEl = root.querySelector(".ltx_title_document");
        if (titleEl) {
          titleEl.querySelectorAll(".ltx_tag").forEach((t) => t.remove());
        }

        const abs = root.querySelector(".ltx_abstract");
        if (abs) {
          const absTitle = abs.querySelector(".ltx_title_abstract");
          if (absTitle) {
            const cleaned = stripRawTexSpacing(absTitle.textContent ?? "");
            const h2 = doc.createElement("h2");
            h2.textContent = /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : "Abstract";
            absTitle.replaceWith(h2);
          }
        }

        for (const el of Array.from(root.querySelectorAll("p, h1, h2, h3, h4, h5, h6"))) {
          if (el.querySelector("img, math, svg, object, table")) continue;
          const raw = squeeze(el.textContent);
          if (raw && !stripRawTexSpacing(raw)) {
            el.remove();
          }
        }

        extractFramedText(root, doc);
        unwrapEquationTables(root, doc);
        extractInlineFootnotes(root, doc);
        cleanListsAndBibliography(root, doc);
        unwrapTransformedWrappers(root);
        mergeRuninHeadings(root, doc);
        normalizeInlineFormatting(root, doc);
        cleanAlgorithms(root, doc);
        cleanFiguresAndTables(root, doc);
      },
      skipTailPrune: true,
    });

    const applied = recipe.apply({ document, source });
    if (!applied) return undefined;
    return {
      ...applied,
      ...(byline ? { byline } : {}),
    };
  },
};
