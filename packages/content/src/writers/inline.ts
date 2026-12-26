import type { Dest, DisplayEquation, Image, Inline, InlineEquation, Link, XRef } from "../document";
import { isWebUrl } from "../semantic";
import type { Output } from "./output";

const backtick = "\x60";

// Escaping is confined to the target notation. No token, URL substring or
// neighboring paragraph can cause a source node to be reclassified here.
export function escapeMarkdown(text: string, inCell = false, lineStart = true) {
  let value = text.replace(/([\\\x60*_[\]~<>$])/gu, "\\$1");
  if (inCell) value = value.replaceAll("|", "\\|");
  return value.replace(/(^|\n)([ \t]*)(#{1,6}(?=\s|$)|[+-](?=\s)|\d+[.)](?=\s)|-{3,}|={3,})/gu,
    (all: string, start: string, space: string, marker: string) => {
      if (!start && !lineStart) return all;
      const safe = /^\d/u.test(marker) ? marker.slice(0, -1) + "\\" + marker.slice(-1) : "\\" + marker;
      return start + space + safe;
    });
}

export function field(w: Output, id: string, text: string) {
  w.write(w.markdown ? escapeMarkdown(text, w.inCell, w.atLineStart) : text, id);
}

export function anchor(w: Output, id: string, block = false) {
  // Source IDs belong to a restricted ASCII alphabet. Never derive a fragment
  // from heading text or rely on a particular Markdown parser's slug algorithm.
  if (w.markdown && w.anchors.has(id)) w.write('<a id="q-' + id + '"></a>' + (block && !w.inCell ? "\n\n" : ""));
}

export function destination(w: Output, dest: Dest): string | undefined {
  switch (dest.kind) {
    case "node": return "#q-" + dest.target;
    case "url": return isWebUrl(dest.url) ? dest.url : undefined;
    case "resource": return w.url(dest.target);
    case "unresolved": return dest.fallbackUrl && isWebUrl(dest.fallbackUrl) ? dest.fallbackUrl : undefined;
    case "email": return "mailto:" + dest.address;
    case "material": return undefined;
    case "moment": {
      const url = w.url(dest.media);
      return url && url.split("#", 1)[0] + "#t=" + dest.atMs / 1000;
    }
  }
}

function target(url: string, title?: string) {
  // Encode structural delimiters even in balanced pairs. Leave existing percent
  // escapes intact and keep query separators as ordinary URL characters.
  const address = url.replace(/[()[\]<>"'\x60|\\\s]/gu,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
  const attr = title?.replace(/[\r\n]+/gu, " ").replace(/(["\\|])/gu, "\\$1");
  return "](" + address + (attr ? ' "' + attr + '"' : "") + ")";
}

/** Use a readable, non-clickable label for destinations the target cannot express. */
export function link(w: Output, id: string, url: string | undefined, body: () => void, title?: string) {
  if (!w.markdown) return body();
  if (!url) {
    w.decide(id, "fallback", "destination-unavailable");
    w.warn(id, "LINK_FALLBACK", "The destination has no portable URL. The label was preserved.");
    return body();
  }
  w.write("[");
  body();
  w.write(target(url, title), id);
}

function image(w: Output, node: Pick<Image, "id" | "alt" | "title" | "source">, actionName?: string) {
  if (w.duplicates.has(node.id)) {
    w.decide(node.id, "suppressed", "sameMeaning.alt");
    return;
  }
  const alt = node.alt ?? node.title ?? actionName ?? "Image";
  const label = actionName && alt === "" ? actionName : alt;
  if (!w.markdown) {
    if (!label) w.decide(node.id, "suppressed", "empty-text-alternative");
    else field(w, node.id, label);
    return;
  }
  const url = w.url(node.source);
  if (!url) {
    w.decide(node.id, "fallback", "image-not-portable");
    w.warn(node.id, "IMAGE_FALLBACK", "The image has no portable URL. Its alternative was preserved.");
    field(w, node.id, label || "Image unavailable");
    return;
  }
  w.write("![");
  field(w, node.id, label.replace(/[\r\n]+/gu, " "));
  w.write(target(url, node.title), node.id);
}

function inlineLink(w: Output, node: Link | XRef) {
  const { dest, id } = node;
  const targetNode = dest.kind === "node" ? w.nodes.get(dest.target) : undefined;
  const note = node.func === "ref" && node.kind === "footnote" && dest.kind === "node"
    ? w.footnotes.get(dest.target) : undefined;
  const label = node.func === "link" ? node.name : node.numberText ?? targetNode?.numberText ?? note ?? "Reference";
  if (note && w.markdown) {
    w.write("[^" + note + "]", id);
    return;
  }
  if (note && node.numberText !== undefined) {
    w.write("[");
    field(w, id, node.numberText);
    w.write("]");
    return;
  }
  const body = () => {
    if (note) w.write("[");
    const start = w.length;
    inlines(w, node.body, label);
    if (w.length === start) field(w, id, label);
    if (note) w.write("]");
  };
  if (!w.markdown) return body();
  if (dest.kind === "unresolved" && dest.fallbackUrl) {
    w.decide(id, "fallback", "unresolved-destination");
    w.warn(id, "LINK_UNRESOLVED", "The link uses its declared fallback URL.");
  }
  link(w, id, destination(w, dest), body, node.func === "link" ? node.title : undefined);
}

function fence(text: string, min: number) {
  let length = min;
  for (const match of text.matchAll(/\x60+/gu)) length = Math.max(length, match[0].length + 1);
  return backtick.repeat(length);
}

export function code(w: Output, id: string, value: string, block: boolean, syntax?: string, literal = true) {
  const emit = (encode?: (part: string) => string) => {
    if (literal) w.leaf(id, value, encode);
    else w.write(encode ? encode(value) : value, id);
  };
  if (!w.markdown) return emit();
  if (block && !w.inCell) {
    const delimiter = fence(value, 3);
    const info = (syntax ?? "").replace(/[\x60\r\n<>]/gu, " ");
    w.write(delimiter + info + "\n");
    emit();
    if (value && !value.endsWith("\n")) w.write("\n");
    w.write(delimiter);
    return;
  }
  const delimiter = fence(value, 1);
  const padding = value.startsWith(backtick) || value.endsWith(backtick) ||
    (value.startsWith(" ") && value.endsWith(" ") && !!value.trim()) ? " " : "";
  w.write(delimiter + padding);
  emit((part) => {
    const flat = part.replace(/\r?\n/gu, " ");
    return w.inCell ? flat.replaceAll("|", "\\|") : flat;
  });
  w.write(padding + delimiter);
}

export function equation(w: Output, eq: InlineEquation | DisplayEquation) {
  if (eq.agreement === "unverified" || eq.agreement === "conflict") {
    const conflict = eq.agreement === "conflict";
    const warning = conflict ? "Conflicting formula representations" : "Unverified formula representations";
    w.warn(eq.id, conflict ? "FORM_CONFLICT" : "FORM_UNVERIFIED", warning);
    w.write(warning + (eq.block ? "\n\n" : " "));
  }
  w.join(eq.forms, eq.block ? "\n\n" : " / ", (form, i) => {
    if (eq.agreement === "equivalent" && i !== 0) {
      w.decide(form.id, "suppressed", "equivalent-form");
      return;
    }
    if (form.format === "image") return image(w, { ...form, alt: eq.alt ?? "Formula" });
    if (!w.markdown || form.format === "text") return field(w, form.id, form.value);
    if (form.format !== "tex" || form.value.includes("$$")) {
      w.warn(form.id, "FORM_LITERAL", "The formula is displayed as literal source in Markdown.");
      return code(w, form.id, form.value, eq.block, form.format, false);
    }
    const block = eq.block && !w.inCell;
    const escaped = form.value.includes("$");
    w.write(block ? "$$\n" : escaped ? "\\(" : "$");
    w.write(w.inCell ? form.value.replaceAll("|", "\\|") : form.value, form.id);
    w.write(block ? "\n$$" : escaped ? "\\)" : "$");
  });
  if (eq.numberText) {
    w.write(" ");
    field(w, eq.id, eq.numberText);
  }
}

const marks = {
  strong: "**", emph: "*", strike: "~~", sub: "sub", super: "sup", highlight: "mark",
} as const;
const spans = {
  insert: "ins", delete: "del", keyboard: "kbd", cite: "cite", quote: "q", abbreviation: "abbr",
  time: "time", term: "dfn", "bidi-isolate": "bdi", "bidi-override": "bdo", other: "",
} as const;

function formatMark(w: Output, node: Extract<Inline, { func: keyof typeof marks | "q.span" }>, actionName?: string) {
  const token = node.func === "q.span" ? spans[node.meaning ?? "other"] : marks[node.func];
  if (token === "*" || token === "**" || token === "~~") {
    return w.emphasis(token, () => inlines(w, node.body, actionName));
  }
  if (w.markdown && token) w.write("<" + token + ">");
  inlines(w, node.body, actionName);
  if (w.markdown && token) w.write("</" + token + ">");
}

export function inlines(w: Output, nodes: readonly Inline[], actionName?: string) {
  for (const node of nodes) {
    const { id } = node;
    anchor(w, id);
    switch (node.func) {
      case "text":
        w.leaf(id, node.text, w.markdown ? (text) => escapeMarkdown(text, w.inCell, w.atLineStart) : undefined);
        break;
      case "raw": code(w, id, node.text, false); break;
      case "image": image(w, node, actionName); break;
      case "link": case "ref": inlineLink(w, node); break;
      case "linebreak": w.write(w.markdown ? "  \n" : "\n", id); break;
      case "math.equation": equation(w, node); break;
      case "q.ruby":
        if (w.markdown) w.write("<ruby>");
        inlines(w, node.body, actionName);
        w.write(w.markdown ? "<rt>" : " (");
        inlines(w, node.reading, actionName);
        w.write(w.markdown ? "</rt></ruby>" : ")");
        break;
      case "q.inline-ext":
        w.decide(id, "fallback", "unsupported-inline-extension");
        w.warn(id, "EXTENSION_FALLBACK", "The inline extension uses its supplied alternative.");
        inlines(w, node.fallback, actionName);
        break;
      default: formatMark(w, node, actionName);
    }
  }
}
