import type { Element, RootContent } from "hast";
import type { Block, Cell, Table } from "@read/content";
import { type Context, fragmentIdentifier, integerProperty, isElement, language, propertyString, sourceAnchor } from "./html-source";

type Flow = (nodes: readonly RootContent[], path: string, c: Context) => Block[];
type Group = { kind: "thead" | "tbody" | "tfoot"; rows: Element[] };

function headersOf(cell: Element) {
  const value = cell.properties.headers;
  return (Array.isArray(value) ? value.map(String) : String(value ?? "").split(/\s+/u))
    .map((id) => fragmentIdentifier(id.replace(/^reader-/u, ""))).filter((id): id is string => !!id);
}

function groupsOf(table: Element): Group[] {
  const groups: Group[] = [];
  for (const el of table.children.filter(isElement)) {
    if (el.tagName === "tr") {
      if (groups.at(-1)?.kind !== "tbody") groups.push({ kind: "tbody", rows: [] });
      groups.at(-1)!.rows.push(el);
    }
    if (el.tagName !== "thead" && el.tagName !== "tbody" && el.tagName !== "tfoot") continue;
    const rows = el.children.filter((n): n is Element => isElement(n) && n.tagName === "tr");
    if (rows.length) groups.push({ kind: el.tagName, rows });
  }
  const order = { thead: 0, tbody: 1, tfoot: 2 };
  return groups.sort((a, b) => order[a.kind] - order[b.kind]);
}

/** Normalize the grid once. Every writer reads these same occupied coordinates. */
export function tableBlocks(el: Element, path: string, c: Context, flow: Flow): Block[] {
  const groups = groupsOf(el);
  const rows = groups.reduce((count, group) => count + group.rows.length, 0);
  const table: Table = {
    id: c.id(), func: "table", rows, columns: 0, headRows: 0, footRows: 0, cells: [], ...language(el),
  };
  const caption = el.children.filter(isElement).filter((n) => n.tagName === "caption")
    .flatMap((n) => flow(n.children, path + "/caption", c));
  if (!rows) return caption;
  const names = new Map<string, string | null>();
  const pending = new Map<Cell, string[]>();
  const spans: number[] = [];
  const rowGroups: NonNullable<Table["rowGroups"]> = [];
  let y = 0;
  let filled = 0;
  const overflow = () => { throw new Error(c.input.outputBudgetErrorCode); };
  for (const group of groups) {
    const end = y + group.rows.length;
    if (group.kind === "thead") table.headRows += group.rows.length;
    else if (group.kind === "tfoot") table.footRows += group.rows.length;
    else rowGroups.push({ id: c.id(), y, rows: group.rows.length });
    for (const row of group.rows) {
      let x = 0;
      for (const td of row.children.filter(isElement)) {
        if (td.tagName !== "td" && td.tagName !== "th") continue;
        const colspan = integerProperty(td, "colSpan");
        const rowspan = propertyString(td, "rowSpan") === "0" ? end - y : Math.min(end - y, integerProperty(td, "rowSpan"));
        // An earlier rowspan can start in the middle of the next cell's requested width.
        let free = 0;
        while (free < colspan) {
          if (x + free >= c.tableSlots / rows) overflow();
          if ((spans[x + free] ?? 0) > y) { x += free + 1; free = 0; }
          else free++;
        }
        const header = td.tagName === "th";
        const scope = propertyString(td, "scope")?.toLowerCase();
        const align = propertyString(td, "align")?.toLowerCase();
        const cell: Cell = {
          id: c.id(), func: "table.cell", x, y, colspan, rowspan, header, ...language(td),
          body: flow(td.children, path + "/row[" + y + "]/cell[" + x + "]", c),
          ...(header && (scope === "row" || scope === "col" || scope === "rowgroup" || scope === "colgroup") ? { scope } : {}),
          ...(align === "left" || align === "right" || align === "center" || align === "start" || align === "end" ? { align } : {}),
        };
        const name = sourceAnchor(td, c, true);
        c.anchor(td, cell);
        // Rows have no separate content node. Their first authored cell is
        // also the start of the row, including when earlier cells span it.
        if (table.cells.at(-1)?.y !== y) c.anchor(row, cell);
        if (name && header) names.set(name, names.has(name) ? null : cell.id);
        const headers = headersOf(td);
        if (headers.length) pending.set(cell, headers);
        table.cells.push(cell);
        for (let col = x; col < x + colspan; col++) spans[col] = y + rowspan;
        filled += rowspan * colspan;
        x += colspan;
      }
      table.columns = Math.max(table.columns, x);
      y++;
    }
  }
  if (!table.columns) return caption;
  const area = rows * table.columns;
  if (area > c.tableSlots || area - filled > c.input.maxNodes || area - filled > c.outputBudget.remainingBytes / 80) overflow();
  c.tableSlots -= area;
  if (rowGroups.length > 1) table.rowGroups = rowGroups;
  if (filled < area) {
    const occupied = new Uint8Array(area);
    for (const cell of table.cells) {
      for (let r = cell.y; r < cell.y + cell.rowspan; r++) {
        const index = r * table.columns + cell.x;
        occupied.fill(1, index, index + cell.colspan);
      }
    }
    for (let index = 0; index < area; index++) {
      if (!occupied[index]) table.cells.push({
        id: c.id(), func: "table.cell", header: false, x: index % table.columns, y: Math.floor(index / table.columns),
        rowspan: 1, colspan: 1, body: [],
      });
    }
    table.cells.sort((a, b) => a.y - b.y || a.x - b.x);
    c.doc.diagnostics.push({ stage: "normalize", code: "TABLE_PADDED", node: table.id,
      severity: "info", detail: "Empty slots added for missing cells in a ragged source table." });
  }
  for (const [cell, keys] of pending) {
    const ids = [...new Set(keys.map((key) => names.get(key)).filter((id): id is string => !!id && id !== cell.id))];
    if (ids.length) cell.headers = ids;
    if (ids.length !== keys.length) c.doc.diagnostics.push({ stage: "normalize", code: "TABLE_HEADER_UNRESOLVED",
      node: cell.id, severity: "warning", detail: "One or more authored header references could not be resolved." });
  }
  return caption.length ? [{ id: c.id(), func: "figure", kind: "table", body: [table], caption }] : [table];
}
