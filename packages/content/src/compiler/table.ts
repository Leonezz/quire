import type { Block, Cell, Table } from "../document";
import { PLAN_LIMITS } from "../plan";
import { language, PlanWriter, ReaderCompileError } from "./writer";

type EmitBlocks = (body: readonly Block[]) => string[];

function emitCell(w: PlanWriter, cell: Cell, blocks: EmitBlocks): string {
  if (cell.colspan > PLAN_LIMITS.maxColSpan || cell.rowspan > PLAN_LIMITS.maxRowSpan) {
    // A browser would silently clamp these values and associate data with the wrong row.
    throw new ReaderCompileError("PLAN_LIMIT", "Table span exceeds the reader's native limits");
  }
  const body = blocks(cell.body);
  const row = cell.scope === "row" || cell.scope === "rowgroup";
  return w.emit(cell.id, {
    op: "cell", as: cell.header ? "th" : "td", style: cell.header ? row ? "row-head" : "col-head" : "data-cell",
    rowSpan: cell.rowspan, colSpan: cell.colspan, headers: (cell.headers ?? []).map((id) => w.target(id)),
    ...(cell.scope ? { scope: cell.scope } : {}), ...(cell.align ? { align: cell.align } : {}),
    children: cell.lang || cell.dir ? [w.box(undefined, "div", "normal", body, language(cell))] : body,
  });
}

/** Validated cells are ordered by (y,x). Walk once without allocating a second
 * occupancy grid. A row fully covered by earlier spans still needs its own tr. */
export function emitTable(w: PlanWriter, table: Table, blocks: EmitBlocks) {
  w.checkCapacity(table.rows + table.cells.length);
  const groups: string[] = [];
  let cursor = 0;
  let y = 0;
  function rows(tag: "thead" | "tbody" | "tfoot", until: number, id?: string) {
    if (y === until) return;
    const section: string[] = [];
    for (; y < until; y++) {
      const cells: string[] = [];
      while (table.cells[cursor]?.y === y) {
        cells.push(emitCell(w, table.cells[cursor++]!, blocks));
      }
      section.push(w.box(undefined, "tr", "normal", cells));
    }
    groups.push(w.box(id, tag, "normal", section));
  }
  rows("thead", table.headRows);
  for (const group of table.rowGroups ?? []) {
    rows("tbody", group.y);
    rows("tbody", group.y + group.rows, group.id);
  }
  rows("tbody", table.rows - table.footRows);
  rows("tfoot", table.rows);
  return w.box(table.id, "table", "table", groups, {
    ...language(table), name: w.copy(table.numberText ?? "Scrollable table"),
  });
}
