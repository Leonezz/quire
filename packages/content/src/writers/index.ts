import type { Block, Callout, ContentDocument, Enum, Figure, List } from "../document";
import { anchor, code, destination, equation, escapeMarkdown, field, inlines, link } from "./inline";
import { Output, TextWriterError, type TextOutput, type TextWriterOptions } from "./output";
import { table } from "./table";

export { TextWriterError, type TextOutput, type TextWriterOptions } from "./output";
export { writeTypst, type TypstOptions } from "./typst";

const calloutNames: Record<Callout["kind"], string> = {
  caution: "CAUTION", important: "IMPORTANT", "key-point": "IMPORTANT", note: "NOTE",
  tip: "TIP", warning: "WARNING", other: "NOTE",
};

function timestamp(ms: number) {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const two = (value: number) => String(value).padStart(2, "0");
  return (hours ? hours + ":" : "") + two(Math.floor(seconds / 60) % 60) + ":" + two(seconds % 60);
}

function numbered(w: Output, node: Block) {
  if (node.numberText !== undefined) {
    field(w, node.id, node.numberText);
    w.write(" ");
  }
}

function quote(w: Output, emit: () => void) {
  if (!w.markdown || w.inCell) return emit();
  w.write("> ");
  w.indent("> ", emit);
}

function list(w: Output, node: List | Enum) {
  const ordered = node.func === "enum";
  const reversed = ordered && node.reversed;
  let ordinal = ordered ? node.start ?? (reversed ? node.items.length : 1) : 1;
  w.join<(List | Enum)["items"][number]>(node.items, node.tight === false ? "\n\n" : "\n", (item) => {
    if (item.func === "enum.item" && item.value !== undefined) ordinal = item.value;
    const marker = ordered ? ordinal + ". " : "- ";
    w.object(item.id, () => {
      w.write(marker);
      if (item.checked !== undefined) w.write(item.checked ? "[x] " : "[ ] ", item.id);
      anchor(w, item.id);
      w.indent(" ".repeat(marker.length), () => blocks(w, item.body));
    });
    ordinal += reversed ? -1 : 1;
  });
}

function figure(w: Output, node: Figure) {
  const caption = () => {
    numbered(w, node);
    if (!node.caption) return;
    const italic = w.markdown && node.caption.length === 1 && node.caption[0]?.func === "par";
    if (italic) w.write("*");
    blocks(w, node.caption);
    if (italic) w.write("*");
  };
  const body = () => blocks(w, node.body);
  const credit = () => {
    if (node.credit) inlines(w, node.credit);
  };
  if (node.kind === "algorithm") {
    w.join([() => quote(w, caption), body, credit], "\n\n", (render) => render());
  } else {
    w.join([body, caption, credit], "\n\n", (render) => render());
  }
}

function block(w: Output, node: Block) {
  const { id } = node;
  anchor(w, id, true);
  switch (node.func) {
    case "heading": {
      if (w.markdown && !w.inCell) w.write("#".repeat(Math.min(6, node.level)) + " ");
      if (w.markdown && node.level > 6) w.warn(id, "HEADING_DEPTH", "Markdown headings are limited to six levels.");
      numbered(w, node);
      inlines(w, node.body);
      return;
    }
    case "par":
      numbered(w, node);
      if (node.role === "algorithm-line" && node.indent) {
        if (node.indent > 4_096) throw new TextWriterError("OUTPUT_LIMIT", "Algorithm indentation exceeds the output budget");
        w.write("  ".repeat(node.indent));
      }
      inlines(w, node.body);
      return;
    case "q.section": case "q.aside": return blocks(w, node.body);
    case "q.group":
      if (node.purpose === "algorithm") return quote(w, () => blocks(w, node.body, "\n"));
      return blocks(w, node.body);
    case "q.actions":
      field(w, id, node.name);
      for (const item of node.items) {
        w.write("\n- ");
        inlines(w, [item]);
      }
      return;
    case "q.metadata":
      w.join(node.fields, "\n", (f) => w.object(f.id, () => {
        if (w.markdown) w.write("**");
        inlines(w, f.label);
        if (w.markdown) w.write("**");
        w.write(": ");
        blocks(w, f.value);
      }));
      return;
    case "q.callout":
      return quote(w, () => {
        if (w.markdown) w.write("[!" + calloutNames[node.kind] + "]\n");
        if (node.title) {
          inlines(w, node.title);
          w.write("\n");
        }
        blocks(w, node.body);
      });
    case "quote":
      return quote(w, () => {
        blocks(w, node.body);
        if (node.attribution) {
          w.write("\n\n");
          inlines(w, node.attribution);
        }
      });
    case "q.disclosure":
      inlines(w, node.summary);
      w.write("\n\n");
      return blocks(w, node.body);
    case "q.divider": return w.write("---");
    case "list": case "enum": return list(w, node);
    case "terms":
      w.join(node.entries, "\n\n", (entry) => w.object(entry.id, () => {
        w.join(entry.terms, ", ", (term) => {
          if (w.markdown) w.write("**");
          inlines(w, term);
          if (w.markdown) w.write("**");
        });
        for (const definition of entry.definitions) {
          w.write(w.markdown ? "\n: " : "\n");
          blocks(w, definition);
        }
      }));
      return;
    case "raw": return code(w, id, node.text, true, [node.syntax, node.info].filter(Boolean).join(" "));
    case "math.equation": return equation(w, node);
    case "table": return table(w, node, (body) => blocks(w, body, " "));
    case "figure": return figure(w, node);
    case "q.footnote": {
      const number = w.footnotes.get(id)!;
      if (w.markdown) w.write("[^" + number + "]: ", id);
      else {
        w.write("[");
        field(w, id, node.numberText ?? number);
        w.write("] ");
      }
      return w.indent(w.markdown ? "    " : "", () => blocks(w, node.body));
    }
    case "q.bib-entry":
      numbered(w, node);
      blocks(w, node.body);
      if (node.doi) {
        w.write(" ");
        field(w, id, node.doi);
      }
      if (node.url && w.markdown) {
        w.write(" ");
        link(w, id, destination(w, { kind: "url", url: node.url }), () => w.write("Open reference"));
      }
      return;
    case "q.utterance": {
      // Plain transcript anchors cover only spoken text. Speaker and timestamp
      // remain structured fields in the document and visible in Markdown.
      const start = w.starts.get(id);
      if (w.markdown && start !== undefined) w.write("[" + timestamp(start) + "] ", id);
      if (w.markdown && node.speaker) {
        w.write("**");
        field(w, id, node.speaker);
        w.write("**: ");
      }
      return blocks(w, node.body);
    }
    case "q.media":
      link(w, id, w.url(node.source), () => field(w, id, node.name));
      if (node.fallback) {
        w.write("\n\n");
        blocks(w, node.fallback);
      }
      return;
    case "q.alternatives": {
      if (node.agreement !== "equivalent") {
        const conflict = node.agreement === "conflict";
        const message = conflict ? "Conflicting alternatives" : "Unverified alternatives";
        w.warn(id, conflict ? "ALTERNATIVES_CONFLICT" : "ALTERNATIVES_UNVERIFIED", message);
        w.write(message + "\n\n");
      }
      return w.join(node.variants, "\n\n", (variant) => w.object(variant.id, () => blocks(w, variant.body)));
    }
    case "q.ext":
      w.decide(id, "fallback", "unsupported-block-extension");
      w.warn(id, "EXTENSION_FALLBACK", "The block extension uses its supplied alternative.");
      return blocks(w, node.fallback);
    case "q.unresolved":
      w.warn(id, "UNRESOLVED_CONTENT", "The full content is unavailable.");
      if (node.dest) link(w, id, destination(w, node.dest), () => field(w, id, node.summary));
      else field(w, id, node.summary);
      w.decide(id, node.fallback ? "fallback" : "unavailable", "unresolved-content");
      if (node.fallback) {
        w.write("\n\n");
        blocks(w, node.fallback);
      }
      return;
  }
}

function blocks(w: Output, body: readonly Block[], separator = "\n\n") {
  w.join(body, separator, (n) => {
    const start = w.length;
    w.object(n.id, () => block(w, n));
    if (w.length === start) w.decide(n.id, "suppressed", "no-text-output");
  });
}

function write(w: Output): TextOutput {
  const title = w.title?.replace(/[\r\n]+/gu, " ").trim();
  if (title) {
    w.write(w.markdown ? "# " + escapeMarkdown(title) : title);
    if (w.doc.body.length) w.write("\n\n");
  }
  blocks(w, w.doc.body);
  return w.finish();
}

/** Project a validated document directly, without a DOM or a second article parser. */
export function writeMarkdown(doc: ContentDocument, options: TextWriterOptions = {}): TextOutput {
  return write(new Output(doc, "markdown", options));
}

export function writePlainText(doc: ContentDocument, options: TextWriterOptions = {}): TextOutput {
  return write(new Output(doc, "plain", options));
}
