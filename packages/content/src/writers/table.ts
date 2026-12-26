import type { Block, Cell, Table } from "../document";
import { anchor } from "./inline";
import { Output, TextWriterError } from "./output";

function alignment(align: Cell["align"], rtl: boolean) {
  if (align === "start") align = rtl ? "right" : "left";
  if (align === "end") align = rtl ? "left" : "right";
  switch (align) {
    case "left": return ":---";
    case "right": return "---:";
    case "center": return ":---:";
    default: return "---";
  }
}

/** GFM and plain text have no row/column spans. A continuation occupies its
 * original column and refers to the original cell, including on subsequent rows. */
export function table(w: Output, node: Table, blocks: (body: readonly Block[]) => void) {
  const { columns, rows, cells } = node;
  const area = rows * columns;
  w.checkCapacity(area);
  const grid = new Array<Cell>(area);
  const alignments = new Array<string>(columns).fill("---");
  const rtl = (node.dir ?? w.doc.dir) === "rtl";
  let merged = false;
  for (const cell of cells) {
    if (cell.colspan > 1 || cell.rowspan > 1) merged = true;
    for (let y = cell.y; y < cell.y + cell.rowspan; y++) {
      for (let x = cell.x; x < cell.x + cell.colspan; x++) {
        const index = y * columns + x;
        if (grid[index] || x >= columns || y >= rows) {
          throw new TextWriterError("INVALID_TABLE", "Overlapping or out-of-bounds table cell");
        }
        grid[index] = cell;
        if (cell.align && alignments[x] === "---") alignments[x] = alignment(cell.align, rtl);
      }
    }
  }
  const nested = w.inCell;
  const gfm = w.markdown && !nested;
  const byCell = new Map<string, string>();
  const divider = nested && w.markdown ? " \\| " : " | ";
  if (merged) w.warn(node.id, "TABLE_EXPANDED", "Merged cells are repeated at each logical position.");
  if (nested || node.headRows > 1 || node.footRows || node.rowGroups || cells.some((c) => c.headers?.length)) {
    w.warn(node.id, "TABLE_STRUCTURE", "Text cannot preserve every table group and header association.");
  }
  const separator = () => w.write("\n| " + alignments.join(" | ") + " |");
  if (gfm && !node.headRows) {
    // Do not turn the first data row into a header.
    w.write("| " + " | ".repeat(columns - 1) + " |");
    separator();
    w.write("\n");
  }
  for (let y = 0; y < rows; y++) {
    if (y) w.write(nested ? " / " : "\n");
    if (gfm) w.write("| ");
    for (let x = 0; x < columns; x++) {
      if (x) w.write(divider);
      const cell = grid[y * columns + x];
      if (!cell) throw new TextWriterError("INVALID_TABLE", "Missing logical table cell");
      if (x === cell.x && y === cell.y) {
        w.inCell = true;
        anchor(w, cell.id);
        const { mark } = w;
        w.object(cell.id, () => blocks(cell.body), true);
        if (cell.rowspan > 1 || cell.colspan > 1) byCell.set(cell.id, w.since(mark));
        w.inCell = nested;
      } else {
        w.write(byCell.get(cell.id)!, cell.id, "expand");
      }
    }
    if (gfm) w.write(" |");
    if (gfm && y === 0 && node.headRows) separator();
  }
}
