import type {
  Block, ContentDocument, Dest, DisplayEquation, Inline, InlineEquation, Link, Table, XRef,
} from "../document";
import { isWebUrl } from "../semantic";
import { Output, type TextOutput, type TextWriterOptions } from "./output";

export type TypstOptions = Pick<TextWriterOptions, "title">;

// Only fixed templates emit Typst markup. Text, raw code, formulas and links
// are data inside quoted strings. No resource, package or file is loaded.
const special = /["\\#$\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u;
const mustEscape = (ch: string) => special.test(ch);
function escapeString(value: string) {
  return value.replace(new RegExp(special, "gu"), (ch) => {
    if (ch === '"' || ch === "\\") return "\\" + ch;
    if (ch === "\n") return "\\n";
    if (ch === "\r") return "\\r";
    if (ch === "\t") return "\\t";
    const code = ch.charCodeAt(0);
    return "\\u{" + (code >= 0xd800 && code <= 0xdfff ? "fffd" : code.toString(16)) + "}";
  });
}

const marks = {
  emph: "emph", strong: "strong", strike: "strike", sub: "sub", super: "super", highlight: "highlight",
};
const spans = {
  insert: "underline", delete: "strike", keyboard: "box", cite: "emph", quote: "quote", abbreviation: "",
  time: "", term: "emph", "bidi-isolate": "", "bidi-override": "", other: "",
};

function clock(ms: number) {
  const seconds = Math.floor(ms / 1_000);
  return "[" + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") + "] ";
}

class StaticTypst extends Output {
  private readonly labels = new Map<string, string>();
  private readonly frames = new Map<string, number[]>();

  constructor(doc: ContentDocument, options: TypstOptions) {
    super(doc, "typst", options);
    for (const id of this.footnotes.keys()) this.anchors.add(id);
    for (const id of this.anchors) this.labels.set(id, "q" + this.labels.size);
    for (const rel of doc.relations) {
      if (rel.kind !== "depictsAt") continue;
      const times = this.frames.get(rel.from);
      if (times) times.push(rel.atMs);
      else this.frames.set(rel.from, [rel.atMs]);
    }
  }

  private anchor(id: string) {
    const label = this.labels.get(id);
    if (label) this.write("#box(width: 0pt)[]<" + label + ">");
  }

  private text(value: string, id?: string) {
    this.write('#text("');
    this.write(escapeString(value), id);
    this.write('")');
  }

  private literal(node: Extract<Inline | Block, { func: "text" | "raw" }>) {
    this.write(node.func === "raw" ? '#raw("' : '#text("');
    this.leaf(node.id, node.text, escapeString, mustEscape);
    this.write(node.func === "raw" && node.block ? '", block: true)' : '")');
  }

  private group(name: string, fn: () => void) {
    if (name) this.write("#" + name + "[");
    fn();
    if (name) this.write("]");
  }

  private fallback(id: string, code: string, detail: string) {
    this.decide(id, "fallback", code);
    this.warn(id, code, detail);
  }

  private image(id: string, alt?: string) {
    this.fallback(id, "STATIC_IMAGE", "The static export uses an image description without loading its bytes.");
    this.text(alt ? "[Image: " + alt + "]" : "[Image]", id);
  }

  private equation(eq: InlineEquation | DisplayEquation) {
    this.fallback(eq.id, "FORM_LITERAL", "Formula source is printed literally. No formula code is evaluated.");
    if (eq.agreement === "conflict" || eq.agreement === "unverified") {
      const conflict = eq.agreement === "conflict";
      const message = conflict ? "Conflicting formula representations" : "Unverified formula representations";
      this.warn(eq.id, conflict ? "FORM_CONFLICT" : "FORM_UNVERIFIED", message);
      this.text(message + " ");
    }
    this.join(eq.forms, eq.block ? "\n\n" : " ", (form) => {
      if (form.format === "image") return this.image(form.id, eq.alt);
      this.write('#raw("');
      this.write(escapeString(form.value), form.id);
      this.write(eq.block ? '", block: true)' : '")');
    });
    if (eq.numberText) this.text(" " + eq.numberText, eq.id);
  }

  private link(id: string, dest: Dest, label: () => void) {
    if (dest.kind === "node") {
      const target = this.labels.get(dest.target);
      if (target) return this.group("link(<" + target + ">)", label);
    }
    const url = dest.kind === "url" ? dest.url : dest.kind === "unresolved" ? dest.fallbackUrl : undefined;
    if (url && isWebUrl(url)) {
      if (dest.kind === "unresolved") this.fallback(id, "LINK_UNRESOLVED", "The declared fallback URL is used.");
      this.write('#link("');
      this.write(escapeString(url), id);
      this.write('")[');
      label();
      this.write("]");
      return;
    }
    this.fallback(id, "STATIC_ACTION", "The action has no static destination. Its label is retained.");
    if (dest.kind === "moment") this.text(clock(dest.atMs), id);
    label();
    if (dest.kind === "email") this.text(" (" + dest.address + ")", id);
  }

  private reference(n: Link | XRef) {
    const note = n.func === "ref" && n.kind === "footnote";
    const target = n.dest.kind === "node" ? n.dest.target : undefined;
    const label = n.func === "link" ? n.name : n.numberText ??
      (target && (this.nodes.get(target)?.numberText ?? this.footnotes.get(target))) ?? "Reference";
    this.group(note ? "super" : "", () => this.link(n.id, n.dest, () => {
      if (n.body.length) this.inlines(n.body, label);
      else this.text(label, n.id);
    }));
  }

  private inlines(body: readonly Inline[], action?: string) {
    for (const n of body) {
      this.anchor(n.id);
      switch (n.func) {
        case "text": case "raw": this.literal(n); break;
        case "linebreak": this.write("#linebreak()"); break;
        case "image": this.image(n.id, n.alt || n.title || action); break;
        case "ref": case "link": this.reference(n); break;
        case "math.equation": this.equation(n); break;
        case "q.span":
          this.group(spans[n.meaning ?? "other"], () => this.inlines(n.body, action));
          break;
        case "q.ruby":
          this.fallback(n.id, "RUBY_INLINE", "The reading is shown in parentheses.");
          this.inlines(n.body, action);
          this.text(" (");
          this.inlines(n.reading, action);
          this.text(")");
          break;
        case "q.inline-ext":
          this.fallback(n.id, "EXTENSION_FALLBACK", "The supplied inline alternative is shown.");
          this.inlines(n.fallback, action);
          break;
        default: this.group(marks[n.func], () => this.inlines(n.body, action));
      }
    }
  }

  private grid(n: Table) {
    this.checkCapacity(n.rows * n.columns);
    if (n.rowGroups || n.cells.some((c) => c.headers?.length || c.scope === "rowgroup")) {
      this.warn(n.id, "TABLE_STRUCTURE", "Explicit header associations are not available in static table cells.");
    }
    this.write("#table(columns: " + n.columns + ",\n");
    let header = false;
    for (const c of n.cells) {
      if (!header && c.y < n.headRows) {
        this.write("table.header(\n");
        header = true;
      } else if (header && c.y >= n.headRows) {
        this.write("),\n");
        header = false;
      }
      this.object(c.id, () => {
        const align = c.align ? ", align: " + c.align : "";
        this.write("table.cell(x: " + c.x + ", y: " + c.y + ", colspan: " + c.colspan + ", rowspan: " + c.rowspan + align + ")[");
        this.anchor(c.id);
        this.group(c.header ? "strong" : "", () => this.blocks(c.body));
        this.write("],\n");
      });
    }
    if (header) this.write("),\n");
    this.write(")");
  }

  private numbered(n: Block) {
    if (n.numberText) this.text(n.numberText + " ", n.id);
  }

  private block(n: Block) {
    this.anchor(n.id);
    switch (n.func) {
      case "heading":
        return this.group("heading(level: " + Math.min(6, n.level) +
          (n.id === this.doc.meta.titleNode ? ", outlined: false" : "") + ")", () => {
          this.numbered(n);
          this.inlines(n.body);
        });
      case "par":
        this.numbered(n);
        if (n.role === "algorithm-line" && n.indent) this.write("#h(" + Math.min(n.indent, 32) + "em)");
        return this.inlines(n.body);
      case "q.section": case "q.group": return this.blocks(n.body);
      case "q.aside": return this.group("block(inset: 6pt)", () => this.blocks(n.body));
      case "q.actions":
        this.group("strong", () => this.text(n.name, n.id));
        for (const item of n.items) {
          this.text("  ");
          this.inlines([item]);
        }
        return;
      case "q.metadata":
        return this.join(n.fields, "\n\n", (f) => this.object(f.id, () => {
          this.group("strong", () => this.inlines(f.label));
          this.text(": ");
          this.blocks(f.value);
        }));
      case "quote":
        this.group("quote(block: true)", () => this.blocks(n.body));
        if (n.attribution) this.group("emph", () => this.inlines(n.attribution!));
        return;
      case "q.callout":
        return this.group("block(inset: 6pt, stroke: 0.5pt)", () => {
          this.group("strong", () => n.title ? this.inlines(n.title) : this.text(n.kind, n.id));
          this.write("\n\n");
          this.blocks(n.body);
        });
      case "q.disclosure":
        this.group("strong", () => this.inlines(n.summary));
        this.write("\n\n");
        return this.blocks(n.body);
      case "q.divider": return this.write("#line(length: 100%)");
      case "list": case "enum": {
        const ordered = n.func === "enum";
        const reversed = ordered && n.reversed;
        let number = ordered ? n.start ?? (reversed ? n.items.length : 1) : 1;
        for (const item of n.items) {
          if (item.func === "enum.item" && item.value !== undefined) number = item.value;
          this.object(item.id, () => this.group("block", () => {
            this.anchor(item.id);
            this.text(ordered ? number + ". " : "• ");
            if (item.checked !== undefined) this.text(item.checked ? "[x] " : "[ ] ", item.id);
            this.blocks(item.body);
          }));
          number += reversed ? -1 : 1;
        }
        return;
      }
      case "terms":
        return this.join(n.entries, "\n\n", (entry) => this.object(entry.id, () => {
          this.group("strong", () => this.join(entry.terms, ", ", (term) => this.inlines(term)));
          this.text(": ");
          this.join(entry.definitions, "\n\n", (definition) => this.blocks(definition));
        }));
      case "raw": return this.literal(n);
      case "math.equation": return this.equation(n);
      case "table": return this.grid(n);
      case "figure":
        this.blocks(n.body);
        this.write("\n\n");
        for (const time of this.frames.get(n.id) ?? []) this.text(clock(time), n.id);
        this.numbered(n);
        if (n.caption) this.group("emph", () => this.blocks(n.caption!));
        if (n.credit) {
          this.write("\n\n");
          this.inlines(n.credit);
        }
        return;
      case "q.footnote":
        this.group("super", () => this.text(n.numberText ?? this.footnotes.get(n.id)!, n.id));
        return this.blocks(n.body);
      case "q.bib-entry":
        this.numbered(n);
        this.blocks(n.body);
        if (n.doi) this.text(" " + n.doi, n.id);
        if (n.url) this.link(n.id, { kind: "url", url: n.url }, () => this.text(" Open reference"));
        return;
      case "q.utterance": {
        const time = this.starts.get(n.id);
        if (time !== undefined) this.text(clock(time), n.id);
        if (n.speaker) this.group("strong", () => this.text(n.speaker + ": ", n.id));
        return this.blocks(n.body);
      }
      case "q.media":
        this.fallback(n.id, "STATIC_MEDIA", "Audio and video are represented by their names and alternatives.");
        this.text(n.name, n.id);
        if (n.fallback) this.blocks(n.fallback);
        return;
      case "q.unresolved":
        this.fallback(n.id, "UNRESOLVED_CONTENT", "The full content is unavailable.");
        if (n.dest) this.link(n.id, n.dest, () => this.text(n.summary, n.id));
        else this.text(n.summary, n.id);
        if (n.fallback) this.blocks(n.fallback);
        return;
      case "q.alternatives":
        if (n.agreement !== "equivalent") {
          const conflict = n.agreement === "conflict";
          const label = conflict ? "Conflicting alternatives" : "Unverified alternatives";
          this.warn(n.id, conflict ? "ALTERNATIVES_CONFLICT" : "ALTERNATIVES_UNVERIFIED", label);
          this.text(label);
          this.write("\n\n");
        }
        return this.join(n.variants, "\n\n", (v) => this.object(v.id, () => this.blocks(v.body)));
      case "q.ext":
        this.fallback(n.id, "EXTENSION_FALLBACK", "The supplied block alternative is shown.");
        return this.blocks(n.fallback);
    }
  }

  private blocks(nodes: readonly Block[]) {
    this.join(nodes, "\n\n", (n) => this.object(n.id, () => this.block(n)));
  }

  project() {
    if (this.title) {
      this.group("heading(level: 1, outlined: false)", () => this.text(this.title!));
      this.write("\n\n");
    }
    this.blocks(this.doc.body);
    return this.finish();
  }
}

/** Serialize validated content as static Typst source. This never runs a typesetter. */
export function writeTypst(doc: ContentDocument, options: TypstOptions = {}): TextOutput {
  return new StaticTypst(doc, options).project();
}
