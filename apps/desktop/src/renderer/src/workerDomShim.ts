import { parseHTML } from "linkedom";

type LinkedomParseResult = ReturnType<typeof parseHTML>;

function tableRowsOf(table: Element): Element[] {
  const head: Element[] = [];
  const body: Element[] = [];
  const foot: Element[] = [];
  for (const child of Array.from(table.children)) {
    const tag = child.nodeName.toUpperCase();
    if (tag === "THEAD") {
      for (const row of Array.from(child.children)) {
        if (row.nodeName.toUpperCase() === "TR") head.push(row);
      }
    } else if (tag === "TBODY") {
      for (const row of Array.from(child.children)) {
        if (row.nodeName.toUpperCase() === "TR") body.push(row);
      }
    } else if (tag === "TFOOT") {
      for (const row of Array.from(child.children)) {
        if (row.nodeName.toUpperCase() === "TR") foot.push(row);
      }
    } else if (tag === "TR") {
      body.push(child);
    }
  }
  return [...head, ...body, ...foot];
}

/**
 * LinkeDOM does not implement `HTMLTableElement.prototype.rows` (it creates `<table>` as a
 * plain `HTMLElement`) or `HTMLInputElement.prototype.checked`. Browser-bundled `turndown`
 * parses HTML via `window.DOMParser` (LinkeDOM here) and `turndown-plugin-gfm` dereferences
 * `node.rows[0]` on every `<table>` and `node.checked` on checkbox `<input>`s.
 */
export function patchLinkedomPrototypes(dom: LinkedomParseResult): void {
  const htmlElementProto: object = dom.HTMLElement.prototype;
  if (!Object.getOwnPropertyDescriptor(htmlElementProto, "rows")) {
    Object.defineProperty(htmlElementProto, "rows", {
      configurable: true,
      get(this: Element) {
        return this.nodeName?.toUpperCase() === "TABLE" ? tableRowsOf(this) : undefined;
      },
    });
  }

  const inputProto = Object.getPrototypeOf(dom.document.createElement("input")) as object | null;
  if (inputProto && !Object.getOwnPropertyDescriptor(inputProto, "checked")) {
    Object.defineProperty(inputProto, "checked", {
      configurable: true,
      get(this: Element) {
        return typeof this.hasAttribute === "function" ? this.hasAttribute("checked") : false;
      },
    });
  }
}

// Dedicated Web Workers have no `document` or `window`, while browser builds of
// `decode-named-character-reference` (micromark/remark) and `turndown` access `document`
// and `window.DOMParser` at module initialization / runtime. Install a lightweight LinkeDOM
// document before any normalizer dependencies evaluate.
if (typeof globalThis.document === "undefined") {
  const dom = parseHTML("<!doctype html><html><head></head><body></body></html>");
  patchLinkedomPrototypes(dom);
  Object.assign(globalThis, {
    document: dom.document,
    DOMParser: dom.DOMParser,
    Node: dom.Node,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    DocumentFragment: dom.DocumentFragment,
    ...(typeof globalThis.window === "undefined" ? { window: dom.window } : {}),
  });
}
