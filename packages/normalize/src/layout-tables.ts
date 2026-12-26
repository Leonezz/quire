import {
  elementOwnMaxDisplayWidth,
  isSingleImageSizingContainer,
  mergeMaxDisplayWidthAttr,
} from "./image-geometry";

export type LayoutTableUnwrapMode = "email" | "web-safe";

const SYNTAX_HIGHLIGHT_TABLE_CLASSES = new Set([
  "highlighttable",
  "lntable",
  "rouge-table",
  "syntaxtable",
]);

function isSyntaxHighlightTable(table: Element): boolean {
  for (const token of Array.from(table.classList, (c) => c.toLowerCase())) {
    if (SYNTAX_HIGHLIGHT_TABLE_CLASSES.has(token)) return true;
  }
  // Gutter + code 2-cell syntax tables handled by normalizeSyntaxHighlightingHtml.
  if (table.querySelector("pre")) {
    const rows = Array.from(table.querySelectorAll("tr")).filter(
      (row) => row.closest("table") === table,
    );
    if (rows.length === 1) return true;
  }
  return false;
}

/**
 * Distinguishes semantic tabular data from HTML layout/presentation tables.
 *
 * - `"email"`: full newsletter/email layout-table classification — any table with `role="presentation"|"none"`,
 *   nested `<table>`, `< 2` rows, `< 2` columns, or block flow elements (`p, div, h1..h6, ul, ol, blockquote, hr`)
 *   inside cells without `th`/`thead` is treated as a layout container.
 * - `"web-safe"`: conservative web classification — unwraps explicit `role="presentation"|"none"` tables,
 *   outer wrapper tables around nested `<table>`s, and single-column (`maxCols <= 1`) non-header wrapper stacks,
 *   while preserving all multi-column tables on general web pages (even if cells lack `<th>` or wrap prose in `<p>`).
 */
export function isDataTable(
  table: Element,
  mode: LayoutTableUnwrapMode = "email",
): boolean {
  if (isSyntaxHighlightTable(table)) return true;

  const role = (table.getAttribute("role") ?? "").trim().toLowerCase();
  if (role === "presentation" || role === "none") return false;
  if (table.querySelector("table")) {
    const hasExplicitDataMarker =
      table.classList.contains("ltx_tabular") ||
      Boolean(table.querySelector(":scope > thead, :scope > caption"));
    if (mode === "email" || !hasExplicitDataMarker) return false;
  }

  const rows = Array.from(table.querySelectorAll("tr")).filter(
    (row) => row.closest("table") === table,
  );
  if (rows.length === 0) return false;
  if (table.querySelector("th, thead, caption")) return true;

  let maxCols = 0;
  let minCols = Number.POSITIVE_INFINITY;
  let hasBlockFlowInCell = false;

  for (const row of rows) {
    const cells = Array.from(row.children).filter(
      (c) => c.tagName === "TD" || c.tagName === "TH",
    );
    maxCols = Math.max(maxCols, cells.length);
    minCols = Math.min(minCols, cells.length);
    if (mode === "email") {
      for (const cell of cells) {
        if (
          cell.querySelector(
            "p, div, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, hr",
          )
        ) {
          hasBlockFlowInCell = true;
          break;
        }
      }
    }
  }

  if (maxCols <= 1) return false;

  if (mode === "web-safe") {
    return true;
  }

  if (rows.length < 2 || minCols < 2 || hasBlockFlowInCell) {
    return false;
  }
  return maxCols >= 2;
}

function replaceWithTag(doc: Document, el: Element, tagName: string): Element {
  const replacement = doc.createElement(tagName);
  const id = el.getAttribute("id")?.trim();
  if (id) {
    replacement.setAttribute("id", id);
  }
  if (isSingleImageSizingContainer(el)) {
    const cap = elementOwnMaxDisplayWidth(el);
    if (cap !== undefined) {
      replacement.setAttribute("data-max-display-width", String(cap));
      const innerImg = el.querySelector("img");
      if (innerImg) {
        mergeMaxDisplayWidthAttr(innerImg, cap);
      }
    }
  }
  while (el.firstChild) replacement.appendChild(el.firstChild);
  el.replaceWith(replacement);
  return replacement;
}

function unwrapChildren(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  el.remove();
}

export function unwrapSingleLayoutTable(doc: Document, table: Element): void {
  const ownRows = Array.from(table.querySelectorAll("tr")).filter((row) => row.closest("table") === table);
  const flow = ownRows.length === 1 ? "row" : "column";
  for (const cell of Array.from(table.querySelectorAll("td, th"))) {
    if (cell.closest("table") === table) replaceWithTag(doc, cell, "div");
  }
  for (const row of Array.from(
    table.querySelectorAll("tr, thead, tbody, tfoot, colgroup, col"),
  )) {
    if (row.closest("table") && row.closest("table") !== table) continue;
    if (row.tagName === "COLGROUP" || row.tagName === "COL") {
      row.remove();
    } else if (row.tagName === "TR" && ownRows.length > 1 && row.children.length > 1) {
      replaceWithTag(doc, row, "div").setAttribute("data-flow", "row");
    } else {
      unwrapChildren(row);
    }
  }
  replaceWithTag(doc, table, "div").setAttribute("data-flow", flow);
}

/**
 * Unwraps non-data layout tables inside `root` from innermost to outermost,
 * returning the number of unwrapped tables.
 */
export function unwrapLayoutTables(
  doc: Document,
  root: ParentNode,
  mode: LayoutTableUnwrapMode = "email",
): number {
  const tables = Array.from(root.querySelectorAll("table")).reverse();
  let unwrapped = 0;
  for (const table of tables) {
    if (isSyntaxHighlightTable(table)) continue;
    if (!isDataTable(table, mode)) {
      unwrapSingleLayoutTable(doc, table);
      unwrapped += 1;
    }
  }
  return unwrapped;
}
