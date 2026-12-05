import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import { patchLinkedomPrototypes } from "./workerDomShim";

describe("workerDomShim", () => {
  it("exposes HTMLTableElement.rows in section order without leaking nested tables or non-tables", () => {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    patchLinkedomPrototypes(dom);

    const parsed = new dom.DOMParser().parseFromString(
      `<div>
        <table id="outer">
          <tfoot><tr id="f1"><td>foot</td></tr></tfoot>
          <thead><tr id="h1"><th>head</th></tr></thead>
          <tbody>
            <tr id="b1"><td><table><tr id="nested"><td>inner</td></tr></table></td></tr>
          </tbody>
        </table>
        <table id="empty"></table>
        <div id="not-table"></div>
      </div>`,
      "text/html",
    );

    const outer = parsed.getElementById("outer") as Element & { rows?: Element[] };
    expect(outer.rows?.map((r) => r.getAttribute("id"))).toEqual(["h1", "b1", "f1"]);

    const empty = parsed.getElementById("empty") as Element & { rows?: Element[] };
    expect(empty.rows).toEqual([]);

    const notTable = parsed.getElementById("not-table") as Element & { rows?: Element[] };
    expect(notTable.rows).toBeUndefined();
  });

  it("exposes HTMLInputElement.checked from the checked attribute", () => {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    patchLinkedomPrototypes(dom);

    const parsed = new dom.DOMParser().parseFromString(
      `<ul>
        <li><input id="done" type="checkbox" checked> Done</li>
        <li><input id="todo" type="checkbox"> Todo</li>
      </ul>`,
      "text/html",
    );

    const done = parsed.getElementById("done") as Element & { checked?: boolean };
    const todo = parsed.getElementById("todo") as Element & { checked?: boolean };
    expect(done.checked).toBe(true);
    expect(todo.checked).toBe(false);
  });
});
