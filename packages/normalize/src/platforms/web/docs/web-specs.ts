import type { ArticlePlatformExtractor } from "../../types";
import { normalizeRfcDate, serializeSvgToImage } from "./rfc";

const WEB_SPEC_KEY = "w3c-whatwg-spec";
const ECMARKUP_KEY = "tc39-ecmarkup";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function squeeze(value: string | null | undefined): string {
  return value?.replace(/\s+/gu, " ").trim() ?? "";
}

function uniqueJoined(values: readonly (string | null | undefined)[]): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const cleaned = squeeze(raw);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out.length ? out.join(", ") : undefined;
}

function isIconOrHiddenSvg(svg: Element): boolean {
  const style = svg.getAttribute("style") ?? "";
  if (/display\s*:\s*none|visibility\s*:\s*hidden/iu.test(style)) return true;
  if (svg.querySelector("symbol, use")) return true;
  const width = Number.parseFloat(svg.getAttribute("width") ?? "");
  const height = Number.parseFloat(svg.getAttribute("height") ?? "");
  if (Number.isFinite(width) && width > 0 && width <= 24) return true;
  if (Number.isFinite(height) && height > 0 && height <= 24) return true;
  return false;
}

function extractBikeshedEditors(document: Document): string | undefined {
  const dl = document.querySelector("div.head dl");
  if (!dl) return undefined;
  const editors: string[] = [];
  for (const dt of Array.from(dl.querySelectorAll("dt"))) {
    const label = squeeze(dt.textContent);
    if (!/^(?:editors?|authors?):?$/iu.test(label)) continue;
    if (/former/iu.test(label)) continue;
    let sibling = dt.nextElementSibling;
    while (sibling && sibling.tagName.toLowerCase() === "dd") {
      const pName = sibling.querySelector(".p-name");
      if (pName) {
        const name = squeeze(pName.textContent);
        if (name) editors.push(name);
      } else {
        const raw = squeeze(sibling.textContent)
          .replace(/\([^)]*\)/gu, "")
          .replace(/<[^>]*>/gu, "")
          .split(",")[0]
          ?.trim();
        if (raw) editors.push(raw);
      }
      sibling = sibling.nextElementSibling;
    }
  }
  return uniqueJoined(editors);
}

function extractWebSpecDate(document: Document): string | undefined {
  const timeEl = document.querySelector("div.head time[datetime], time.dt-updated[datetime]");
  const raw =
    timeEl?.getAttribute("datetime") ??
    document.querySelector('meta[name="dcterms.date"]')?.getAttribute("content");
  return normalizeRfcDate(raw);
}

function calloutKindForSpecElement(el: Element): "note" | "tip" | "warning" | "caution" | undefined {
  const classes = el.classList;
  if (classes.contains("example")) return "tip";
  if (classes.contains("warning") || classes.contains("advisement")) return "warning";
  if (classes.contains("issue") || classes.contains("XXX")) return "caution";
  if (classes.contains("note")) return "note";
  return undefined;
}

function stripRedundantCalloutMarker(el: Element) {
  const marker = el.querySelector(":scope > .marker, :scope > strong:first-child, :scope > span.note:first-child");
  if (!marker) return;
  const text = squeeze(marker.textContent).toLowerCase();
  if (/^(?:note|example|warning|issue|advisement|xxx)(?:\s+\d+)?[:.]?$/u.test(text)) {
    marker.remove();
  }
}

export const webSpecAdapter: ArticlePlatformExtractor = {
  key: WEB_SPEC_KEY,
  version: "1",
  apply({ document }) {
    const generator = document.querySelector('meta[name="generator"]')?.getAttribute("content")?.trim() ?? "";
    const isBikeshedOrRespec = /^(?:Bikeshed|ReSpec)\b/iu.test(generator);
    const isBikeshedStructural =
      Boolean(document.body?.classList.contains("h-entry")) &&
      document.querySelector("div.head") !== null &&
      document.querySelector("#abstract, div.p-summary, nav#toc") !== null;
    const isStaticRespec =
      document.querySelector("section#abstract") !== null &&
      document.querySelector("section#sotd") !== null;

    if (!isBikeshedOrRespec && !isBikeshedStructural && !isStaticRespec) return undefined;
    if (!document.body) return undefined;

    const h1Title = squeeze(
      document.querySelector("h1#title, div.head h1, h1.p-name")?.textContent,
    );
    const docTitle = squeeze(document.title);
    const title =
      h1Title && docTitle && h1Title.length <= 6 && docTitle.toLowerCase().startsWith(h1Title.toLowerCase())
        ? docTitle
        : h1Title || docTitle || undefined;
    const byline = extractBikeshedEditors(document);
    const publishedAt = extractWebSpecDate(document);

    // Clone body (not <main>): Bikeshed places div.p-summary Abstract and #references outside <main>.
    const cloned = document.body.cloneNode(true) as Element;
    const summary = cloned.querySelector("div.p-summary");
    if (summary && !summary.querySelector("h1, h2, h3, h4, h5, h6")) {
      const h2 = document.createElement("h2");
      h2.textContent = "Abstract";
      summary.insertBefore(h2, summary.firstChild);
    }

    cloned
      .querySelectorAll(
        [
          "script",
          "style",
          "div.head",
          "nav#toc",
          "#toc-nav",
          "#toc-jump",
          "#toc-toggle",
          "#back-to-top",
          "#sidebar",
          "#respec-ui",
          "p#langSwitch:has(button[lang])",
          "#dfn-panel",
          ".dfn-panel",
          "aside.dfn-panel",
          "details.mdn-anno",
          ".mdn-anno",
          "details.caniuse-status",
          ".caniuse-status",
          "details.wpt-tests-block",
          ".wpt-tests-block",
          "a.self-link",
          ".self-link",
          "#index",
          "#index-defined-here",
          "#index-defined-elsewhere",
          "ul.index",
          "#issues-index",
          "rs-changelog",
        ].join(", "),
      )
      .forEach((el) => el.remove());

    for (const pre of Array.from(cloned.querySelectorAll("pre.idl, pre.def"))) {
      pre.removeAttribute("class");
      if (!pre.querySelector("code")) {
        const code = document.createElement("code");
        code.className = "language-webidl";
        while (pre.firstChild) code.appendChild(pre.firstChild);
        pre.appendChild(code);
      }
    }

    const calloutTargets = Array.from(
      cloned.querySelectorAll(
        "div.note, p.note, aside.note, div.example, aside.example, div.warning, p.warning, div.advisement, p.advisement, div.issue, div.XXX, p.XXX",
      ),
    ).reverse();
    for (const el of calloutTargets) {
      if (!el.parentNode) continue;
      const kind = calloutKindForSpecElement(el);
      if (!kind) continue;
      stripRedundantCalloutMarker(el);
      const bq = document.createElement("blockquote");
      bq.setAttribute("data-callout", kind);
      const id = el.getAttribute("id");
      if (id) bq.setAttribute("id", id);
      if (el.tagName.toLowerCase() === "p") {
        const p = document.createElement("p");
        while (el.firstChild) p.appendChild(el.firstChild);
        bq.appendChild(p);
      } else {
        while (el.firstChild) bq.appendChild(el.firstChild);
      }
      el.replaceWith(bq);
    }

    for (const svg of Array.from(cloned.querySelectorAll("svg"))) {
      if (isIconOrHiddenSvg(svg)) {
        svg.remove();
        continue;
      }
      const img = serializeSvgToImage(document, svg);
      if (img) svg.replaceWith(img);
      else svg.remove();
    }

    return {
      key: WEB_SPEC_KEY,
      version: "1",
      skipTailPrune: true,
      ...(title ? { title } : {}),
      ...(byline ? { byline } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      content: `<article data-source-format="web-spec">${cloned.innerHTML}</article>`,
    };
  },
};

function unwrapElement(document: Document, el: Element) {
  const id = el.getAttribute("id");
  if (id) {
    const span = document.createElement("span");
    span.setAttribute("id", id);
    while (el.firstChild) span.appendChild(el.firstChild);
    el.replaceWith(span);
    return;
  }
  const frag = document.createDocumentFragment();
  while (el.firstChild) frag.appendChild(el.firstChild);
  el.replaceWith(frag);
}

function normalizeGrammar(document: Document, grammar: Element) {
  const productions = Array.from(grammar.children);
  const structured = productions.length > 0 && productions.every((p) => p.localName === "emu-production") &&
    Array.from(grammar.childNodes).every((n) => n.nodeType !== 3 || !n.textContent?.trim());
  // Ecmarkup uses CSS for the "opt" subscript. Keep the modifier distinct
  // from the nonterminal name after converting to a literal.
  for (const opt of grammar.querySelectorAll("emu-opt")) opt.textContent = `[${squeeze(opt.textContent)}]`;
  if (structured && productions.every((p) => p.classList.contains("inline"))) {
    // These are part of running prose, including links to the definitions.
    for (const t of grammar.querySelectorAll("emu-t")) {
      const code = document.createElement("code");
      code.textContent = t.textContent;
      t.replaceWith(code);
    }
    unwrapElement(document, grammar);
    return;
  }
  const container = document.createElement("div");
  if (grammar.id) container.id = grammar.id;
  for (const production of structured ? productions : [grammar]) {
    const pre = document.createElement("pre");
    if (production !== grammar && production.id) pre.id = production.id;
    const code = document.createElement("code");
    code.className = "language-ebnf";
    const parts = Array.from(production.children);
    const firstRhs = parts.findIndex((part) => part.localName === "emu-rhs");
    if (structured && firstRhs > 0 && parts.slice(firstRhs).every((part) => part.localName === "emu-rhs") &&
        Array.from(production.childNodes).every((n) => n.nodeType !== 3 || !n.textContent?.trim())) {
      const rhs = parts.slice(firstRhs);
      code.append(parts.slice(0, firstRhs).map((part) => squeeze(part.textContent)).join(" "));
      for (const part of rhs) {
        const row = document.createElement("span");
        if (part.id) row.id = part.id;
        row.textContent = squeeze(part.textContent);
        code.append(rhs.length === 1 && !production.hasAttribute("oneof") ? " " : "\n  ", row);
      }
    } else {
      // Preserve authored line breaks for uncompiled grammar sources.
      for (const br of production.querySelectorAll("br")) br.replaceWith("\n");
      code.textContent = production.textContent?.trim() ?? "";
    }
    pre.appendChild(code);
    container.appendChild(pre);
  }
  grammar.replaceWith(container);
}

export const ecmarkupAdapter: ArticlePlatformExtractor = {
  key: ECMARKUP_KEY,
  version: "1",
  apply({ document, source }) {
    if (!document.querySelector("emu-clause")) return undefined;
    if (
      source.hostname !== "tc39.es" &&
      !document.querySelector("emu-alg, emu-grammar, emu-intro, #spec-container")
    ) {
      return undefined;
    }

    const versionText = squeeze(
      document.querySelector("h1.version, #spec-container > .version")?.textContent,
    );
    const publishedAt = versionText ? normalizeRfcDate(versionText) : undefined;

    const specTitle = squeeze(document.querySelector("#spec-container > h1.title")?.textContent);
    const docTitle = squeeze(document.title);
    const firstClauseTitle = squeeze(document.querySelector("emu-clause > h1")?.textContent);
    let title: string | undefined;
    if (specTitle) {
      title = specTitle;
    } else if (firstClauseTitle) {
      const prefix = /ECMAScript/iu.test(docTitle) ? "ECMA-262" : docTitle;
      title = prefix ? `${prefix}: ${firstClauseTitle}` : firstClauseTitle;
    } else if (docTitle) {
      title = docTitle;
    }

    const root = document.querySelector("#spec-container") ?? document.body;
    if (!root) return undefined;
    const cloned = root.cloneNode(true) as Element;

    cloned
      .querySelectorAll(
        "script, style, #shortcuts-help, #menu, #menu-toggle, #references-pane, sbib-panel, h1.version, h1.title, #metadata-block, .secnum-link, button",
      )
      .forEach((el) => el.remove());

    // Compute clause heading depths before replacing emu-clause wrappers bottom-up.
    const clauses = Array.from(
      cloned.querySelectorAll("emu-clause, emu-intro, emu-annex"),
    );
    const clauseDepth = new Map<Element, number>();
    for (const clause of clauses) {
      let depth = 1;
      let parent = clause.parentElement;
      while (parent && parent !== cloned) {
        const tag = parent.tagName.toLowerCase();
        if (tag === "emu-clause" || tag === "emu-intro" || tag === "emu-annex") depth += 1;
        parent = parent.parentElement;
      }
      clauseDepth.set(clause, depth);
    }

    for (const clause of clauses.reverse()) {
      const level = Math.min(6, (clauseDepth.get(clause) ?? 1) + 1);
      const heading = Array.from(clause.children).find(
        (child) => child.tagName.toLowerCase() === "h1",
      );
      if (heading) {
        const h = document.createElement(`h${level}`);
        const hid = heading.getAttribute("id");
        if (hid) h.setAttribute("id", hid);
        while (heading.firstChild) h.appendChild(heading.firstChild);
        heading.replaceWith(h);
      }
      const section = document.createElement("section");
      const id = clause.getAttribute("id");
      if (id) section.setAttribute("id", id);
      while (clause.firstChild) section.appendChild(clause.firstChild);
      clause.replaceWith(section);
    }

    for (const note of Array.from(cloned.querySelectorAll("emu-note")).reverse()) {
      const bq = document.createElement("blockquote");
      bq.setAttribute("data-callout", "note");
      const id = note.getAttribute("id");
      if (id) bq.setAttribute("id", id);
      const labelSpan = note.querySelector(":scope > span.note");
      if (labelSpan && /^(?:note|editor'?s note):?$/iu.test(squeeze(labelSpan.textContent))) {
        labelSpan.remove();
      }
      const contents = note.querySelector(":scope > div.note-contents");
      if (contents) {
        while (contents.firstChild) bq.appendChild(contents.firstChild);
      } else {
        while (note.firstChild) bq.appendChild(note.firstChild);
      }
      note.replaceWith(bq);
    }

    for (const grammar of Array.from(cloned.querySelectorAll("emu-grammar")).reverse()) normalizeGrammar(document, grammar);

    for (const eqn of Array.from(cloned.querySelectorAll("emu-eqn")).reverse()) {
      if (eqn.classList.contains("inline")) {
        const span = document.createElement("span");
        while (eqn.firstChild) span.appendChild(eqn.firstChild);
        eqn.replaceWith(span);
      } else {
        const bq = document.createElement("blockquote");
        const p = document.createElement("p");
        while (eqn.firstChild) p.appendChild(eqn.firstChild);
        bq.appendChild(p);
        eqn.replaceWith(bq);
      }
    }

    for (const tbl of Array.from(cloned.querySelectorAll("emu-table")).reverse()) {
      const id = tbl.getAttribute("id");
      const inner = tbl.querySelector(":scope > figure, :scope > table");
      if (inner && id && !inner.getAttribute("id")) {
        inner.setAttribute("id", id);
      }
      unwrapElement(document, tbl);
    }

    for (const codeTag of Array.from(cloned.querySelectorAll("emu-val, emu-const")).reverse()) {
      const code = document.createElement("code");
      while (codeTag.firstChild) code.appendChild(codeTag.firstChild);
      codeTag.replaceWith(code);
    }

    for (const nt of Array.from(cloned.querySelectorAll("emu-nt")).reverse()) {
      const em = document.createElement("em");
      while (nt.firstChild) em.appendChild(nt.firstChild);
      nt.replaceWith(em);
    }

    const unwrapSelector =
      "emu-alg, emu-xref, emu-not-ref, emu-mods, emu-internal-method-dfns, emu-rhs, emu-prodref, emu-production, emu-t, emu-gann, emu-gmod, emu-gprose, emu-meta, emu-opt, emu-params, emu-geq, emu-oneof, emu-constraints";
    for (const el of Array.from(cloned.querySelectorAll(unwrapSelector)).reverse()) {
      unwrapElement(document, el);
    }

    const stageMatch = versionText
      ? /^(?:Stage\s+\d+(?:\.\d+)?(?:\s+Draft)?|Draft\b[^/]*)/iu.exec(versionText.split("/")[0]?.trim() ?? "")
      : null;
    const stageCardHtml = stageMatch
      ? `<dl data-variant="metadata"><dt>Stage</dt><dd>${escapeHtml(stageMatch[0].trim())}</dd></dl>\n`
      : "";

    return {
      key: ECMARKUP_KEY,
      version: "1",
      skipTailPrune: true,
      ...(title ? { title } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      content: `<article data-source-format="ecmarkup">${stageCardHtml}${cloned.innerHTML}</article>`,
    };
  },
};
