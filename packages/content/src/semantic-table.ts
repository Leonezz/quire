import type { Cell, Table } from "./document";

// A tiny document can describe arbitrarily large merged rectangles. Charge their
// expanded area across the whole document before allocating any grid storage.
export const MAX_TABLE_SLOTS = 1_000_000;

function checkHeaders(cells: readonly Cell[], errors: Set<string>): void {
  const byId = new Map(cells.map((cell) => [cell.id, cell]));
  const incoming = new Map<string, number>();
  for (const cell of cells) {
    if (!cell.header && cell.scope !== undefined) errors.add("headers");
    for (const id of cell.headers ?? []) {
      if (!byId.get(id)?.header || id === cell.id) errors.add("headers");
      incoming.set(id, (incoming.get(id) ?? 0) + 1);
    }
  }

  // A chain of header references can be much deeper than the content tree.
  // Remove vertices in topological order rather than recursing through references.
  const ready = cells.filter((cell) => !incoming.has(cell.id));
  for (let i = 0; i < ready.length; i += 1) {
    for (const id of ready[i]!.headers ?? []) {
      const count = incoming.get(id)! - 1;
      incoming.set(id, count);
      const next = byId.get(id);
      if (count === 0 && next) ready.push(next);
    }
  }
  if (ready.length !== cells.length) errors.add("header-cycle");
}

/** Returns the remaining document-wide table budget. */
export function checkTable(table: Table, remaining: number, errors: Set<string>): number {
  const { rows, columns, headRows, footRows, cells } = table;
  if (rows > remaining / columns) {
    errors.add("table-budget");
    return 0;
  }
  const area = rows * columns;
  const bodyEnd = rows - footRows;
  if (headRows > bodyEnd) {
    errors.add("cross-rowgroup");
    return remaining - area;
  }

  // Each row has an exclusive end boundary. Ungrouped body rows can appear
  // before, between or after explicit groups, but never span across them.
  const endRow = new Uint32Array(rows);
  endRow.fill(headRows, 0, headRows);
  let next = headRows;
  for (const group of table.rowGroups ?? []) {
    if (group.y < next || group.rows > bodyEnd - group.y) {
      errors.add("cross-rowgroup");
      return remaining - area;
    }
    endRow.fill(group.y, next, group.y);
    next = group.y + group.rows;
    endRow.fill(next, group.y, next);
  }
  endRow.fill(bodyEnd, next, bodyEnd);
  endRow.fill(rows, bodyEnd);
  checkHeaders(cells, errors);

  const used = new Uint8Array(area);
  let previous = -1;
  let covered = 0;
  for (const cell of cells) {
    const { x, y, colspan, rowspan } = cell;
    if (colspan > columns - x || rowspan > rows - y) {
      errors.add("cell-bound");
      continue;
    }
    const start = y * columns + x;
    if (start <= previous) errors.add("cell-order");
    previous = start;
    if (y + rowspan > endRow[y]!) errors.add("cross-rowgroup");
    for (let row = y; row < y + rowspan; row += 1) {
      for (let slot = row * columns + x, end = slot + colspan; slot < end; slot += 1) {
        if (used[slot]) {
          // Stop on the first collision so even a malicious sequence of
          // overlapping spans can never force more work than the area budget.
          errors.add("overlap");
          return remaining - area;
        }
        used[slot] = 1;
        covered += 1;
      }
    }
  }
  if (covered !== area) errors.add("missing-cell");
  return remaining - area;
}
