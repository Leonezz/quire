import type {
  Actions, Block, Callout, ContentDocument, Disclosure, Figure, Group, MetadataField, Paragraph,
} from "../document";
import type { Style } from "../plan";
import type { ReaderBinding } from "../projection";
import { walkContent } from "../semantic";
import { destination, emitLink, inlineLabel, inlines } from "./inline";
import { emitEquation, emitMedia } from "./media";
import type { ReaderOptions } from "./policy";
import { emitTable } from "./table";
import { language, PlanWriter, type CompiledReader } from "./writer";

export type { ReaderBinding } from "../projection";
export type { ReaderOptions } from "./policy";
export { ReaderCompileError, type CompiledReader } from "./writer";

const headings = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;
const paragraphs: Record<NonNullable<Paragraph["role"]>, Style> = {
  lead: "lead", body: "body", caption: "caption", credit: "credit", byline: "byline",
  note: "note", unknown: "body", "algorithm-line": "algorithm-line",
};
const callouts: Record<Callout["kind"], [Style, string]> = {
  note: ["note", "Note"], tip: ["tip", "Tip"], important: ["important", "Important"],
  "key-point": ["important", "Key point"], warning: ["warning", "Warning"],
  caution: ["caution", "Caution"], other: ["notice", "Notice"],
};
const tones: Record<NonNullable<MetadataField["state"]>, Style> = {
  active: "positive", pending: "caution", withdrawn: "muted", informational: "accent", unknown: "normal",
};
const groups: Record<Group["purpose"], Style> = {
  gallery: "gallery", comparison: "comparison", algorithm: "algorithm", sequence: "stack",
  collection: "stack", conversation: "stack", navigation: "stack", other: "stack", unknown: "stack",
};

function labelControl(w: PlanWriter, source: string, style: Style, label: string, binding: ReaderBinding) {
  return w.emit(source, {
    op: "control", as: binding.type === "jump" || binding.type === "open" ? "anchor" : "button",
    style, nameDisplay: "accessible", name: w.copy(label), action: w.action(binding), children: [w.text(label)],
  }, "object", false);
}

function numbered(w: PlanWriter, node: Block, children: string[]) {
  if (node.numberText !== undefined) {
    children.unshift(w.box(undefined, "span", "marker", [w.field(node.id, node.numberText)]));
  }
  return children;
}

function emitActions(w: PlanWriter, group: Actions) {
  const closed = w.policy.collapse(group);
  const name = w.copy(group.name);
  const children = group.items.map((link) => emitLink(w, link, true));
  const row = w.box(closed ? undefined : group.id, "div", "row", children, { name, ...language(group) });
  if (!closed) return row;
  w.decide(group.id, "collapsed", "focus.share.verified");
  return w.emit(group.id, { op: "fold", summary: name, style: "compact", initial: "closed", children: [row] });
}

function emitDisclosure(w: PlanWriter, node: Disclosure) {
  let interactive = false;
  walkContent(node.summary, (part) => {
    if (part.func === "link" || part.func === "ref" || part.func === "image" ||
        (part.func === "math.equation" && part.forms.some((form) => form.format === "image"))) {
      interactive = true;
    }
  });
  const summary = inlines(w, node.summary);
  const body = blocks(w, node.body);
  // Never put a link or a retry control inside a disclosure toggle.
  if (interactive) {
    return w.box(node.id, "section", "normal", [w.box(undefined, "div", "summary", summary), ...body], language(node));
  }
  const closed = w.policy.mode === "focus" && !w.policy.protected.has(node.id);
  if (closed) w.decide(node.id, "collapsed", "authored-disclosure");
  const fold = w.emit(node.id, {
    op: "fold", style: "normal", initial: closed ? "closed" : "open",
    summary: w.copy(inlineLabel(node.summary, w.policy.inactive)), summaryChildren: summary, children: body,
  });
  return node.lang || node.dir ? w.box(undefined, "div", "normal", [fold], language(node)) : fold;
}

function emitFigure(w: PlanWriter, fig: Figure) {
  const children = blocks(w, fig.body);
  for (const { media, atMs } of w.policy.frames.get(fig.id) ?? []) {
    children.push(labelControl(w, fig.id, "time", "Play from here", { type: "seek", media, atMs }));
  }
  const caption = numbered(w, fig, blocks(w, fig.caption ?? []));
  if (fig.credit) caption.push(w.box(undefined, "small", "credit", inlines(w, fig.credit)));
  if (caption.length) children.push(w.box(undefined, "figcaption", "caption", caption));
  return w.box(fig.id, "figure", "normal", children, language(fig));
}

function timestamp(ms: number) {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const two = (value: number) => String(value).padStart(2, "0");
  return (hours ? hours + ":" : "") + two(Math.floor(seconds / 60) % 60) + ":" + two(seconds % 60);
}

function blocks(w: PlanWriter, body: readonly Block[]): string[] {
  return body.map((node) => emitBlock(w, node));
}

function emitBlock(w: PlanWriter, node: Block): string {
  const { id } = node;
  const lang = language(node);
  switch (node.func) {
    case "q.section":
      return w.box(id, "section", node.role === "abstract" ? "summary" : "normal", blocks(w, node.body), lang);
    case "q.group":
      return w.box(id, node.purpose === "navigation" ? "nav" : "div", groups[node.purpose], blocks(w, node.body), lang);
    case "q.actions": return emitActions(w, node);
    case "q.disclosure": return emitDisclosure(w, node);
    case "q.aside": {
      const closed = w.policy.collapseSponsor(id);
      const content = w.box(closed ? undefined : id, "aside", "secondary", blocks(w, node.body), lang);
      if (!closed) return content;
      w.decide(id, "collapsed", "focus.sponsor.verified");
      return w.emit(id, { op: "fold", summary: w.copy("Sponsored"), style: "compact", initial: "closed", children: [content] });
    }
    case "q.divider": return w.emit(id, { op: "break", kind: "rule" });
    case "heading": {
      const title = id === w.doc.meta.titleNode;
      const target = w.box(id, headings[node.level - 1] ?? "div", title ? "title" : "heading",
        numbered(w, node, inlines(w, node.body)), { ...lang, ...(node.level > 6 ? { headingLevel: node.level } : {}) });
      if (!title) w.outline.push({ target, level: node.level, label: w.copy(inlineLabel(node.body, w.policy.inactive).trim()) });
      return target;
    }
    case "par": {
      const body = inlines(w, node.body);
      // The line marker and the entire statement are the two layout items.
      // Treating each word, reference or formula as a column splits words.
      const children = node.role === "algorithm-line" ? [w.box(undefined, "span", "normal", body)] : body;
      return w.box(id, "p", paragraphs[node.role ?? "body"], numbered(w, node, children), {
        ...lang, ...(node.role === "algorithm-line" && node.indent !== undefined ? { indent: node.indent } : {}),
      });
    }
    case "raw": {
      // Time ranges need a real text leaf. Syntax highlighting can split that
      // leaf across an arbitrary number of tokens, invalidating the offsets.
      if (w.policy.times.get(id)?.some((cue) => cue.range)) {
        const code = w.box(undefined, "code", "plain", [w.text(node.text, id)]);
        return w.box(undefined, "pre", "code-block", [code], lang);
      }
      const surface = w.emit(id, {
        op: "surface", adapter: "code-highlighter", style: "code-block", label: w.copy(node.syntax ?? "Code"),
        asset: w.asset({ type: "literal", value: node.text }), failure: w.copy(node.text),
        ...(node.syntax ? { syntax: w.copy(node.syntax) } : {}),
      });
      return node.lang || node.dir ? w.box(undefined, "div", "normal", [surface], lang) : surface;
    }
    case "math.equation": return emitEquation(w, node);
    case "q.callout": {
      const [style, label] = callouts[node.kind];
      const title = w.box(undefined, "div", "heading", node.title ? inlines(w, node.title) : [w.text(label)]);
      return w.box(id, "aside", style, [title, ...blocks(w, node.body)], lang);
    }
    case "quote": {
      const children = blocks(w, node.body);
      if (node.attribution) children.push(w.box(undefined, "footer", "credit", inlines(w, node.attribution)));
      return w.box(id, "blockquote", "quote", children, lang);
    }
    case "list": case "enum": {
      const ordered = node.func === "enum";
      const items = node.items.map((item) => w.box(item.id, "li", "normal", blocks(w, item.body), {
        ...language(item), ...(item.checked !== undefined ? { checked: item.checked } : {}),
        ...(item.func === "enum.item" && item.value !== undefined ? { ordinal: item.value } : {}),
      }));
      return w.box(id, ordered ? "ol" : "ul", node.tight ? "compact" : "normal", items, {
        ...lang, ...(ordered && node.start !== undefined ? { start: node.start } : {}),
        ...(ordered && node.reversed !== undefined ? { reversed: node.reversed } : {}),
      });
    }
    case "terms": {
      const entries = node.entries.map((entry) => w.box(entry.id, "div", "normal", [
        ...entry.terms.map((term) => w.box(undefined, "dt", "normal", inlines(w, term))),
        ...entry.definitions.map((body) => w.box(undefined, "dd", "normal", blocks(w, body))),
      ]));
      return w.box(id, "dl", "normal", entries, lang);
    }
    case "q.metadata": {
      const fields = node.fields.flatMap((field) => [
        w.box(undefined, "dt", "meta", inlines(w, field.label)),
        w.box(field.id, "dd", tones[field.state ?? "unknown"], blocks(w, field.value)),
      ]);
      return w.box(id, "dl", "meta", fields, lang);
    }
    case "figure": return emitFigure(w, node);
    case "table": return emitTable(w, node, (body) => blocks(w, body));
    case "q.footnote": {
      const children = numbered(w, node, blocks(w, node.body));
      for (const ref of w.policy.backlinks.get(id) ?? []) {
        children.push(labelControl(w, id, "link", "Back to reference", { type: "jump", target: w.target(ref) }));
      }
      return w.box(id, "aside", "footnote", children, lang);
    }
    case "q.bib-entry": {
      const children = numbered(w, node, blocks(w, node.body));
      if (node.doi) children.push(w.box(undefined, "small", "meta", [w.field(id, node.doi)]));
      if (node.url) children.push(labelControl(w, id, "link", "Open reference", {
        type: "open", link: id, dest: { kind: "url", url: node.url },
      }));
      return w.box(id, "div", "supplement", children, lang);
    }
    case "q.utterance": {
      const children: string[] = [];
      const cue = w.policy.playback.get(id);
      if (cue) children.push(labelControl(w, id, "time", timestamp(cue.startMs), {
        type: "seek", media: cue.media, atMs: cue.startMs,
      }));
      if (node.speaker) children.push(w.box(undefined, "div", "speaker", [w.field(id, node.speaker)]));
      return w.box(id, "section", "normal", [...children, ...blocks(w, node.body)], lang);
    }
    case "q.media": return emitMedia(w, node, blocks(w, node.fallback ?? []));
    case "q.unresolved": {
      const children = [w.field(id, node.summary)];
      const binding = node.dest && destination(w, id, node.dest);
      if (binding) children.push(labelControl(w, id, "link", "Open original", binding));
      w.decide(id, node.fallback ? "fallback" : "unavailable", "unresolved-content");
      w.warn(id, "UNRESOLVED_CONTENT", "The full content is unavailable.");
      return w.box(id, "aside", "unresolved", [...children, ...blocks(w, node.fallback ?? [])], lang);
    }
    case "q.alternatives": {
      const variants: string[] = [];
      if (node.agreement !== "equivalent") {
        const conflict = node.agreement === "conflict";
        const label = conflict ? "Conflicting alternatives" : "Unverified alternatives";
        variants.push(w.box(undefined, "div", "warning", [w.text(label)]));
        w.warn(id, conflict ? "ALTERNATIVES_CONFLICT" : "ALTERNATIVES_UNVERIFIED", label);
      }
      for (const variant of node.variants) {
        variants.push(w.box(variant.id, "div", "normal", blocks(w, variant.body), language(variant)));
      }
      return w.box(id, "section", "stack", variants, lang);
    }
    case "q.ext":
      w.decide(id, "fallback", "unsupported-block-extension");
      w.warn(id, "EXTENSION_FALLBACK", "Showing the supplied alternative to a block extension.");
      return w.box(id, "div", "normal", blocks(w, node.fallback), lang);
  }
}

/** Compile a validated, bounded document. The same revision can produce multiple
 * independent plans without changing source nodes, resources, or annotation IDs. */
export function compileReaderPlan(doc: ContentDocument, options: ReaderOptions = {}): CompiledReader {
  const w = new PlanWriter(doc, options);
  const children = blocks(w, doc.body);
  if (doc.meta.extent === "abstract" && doc.meta.companions) {
    const actions: string[] = [];
    for (const [entry, companion] of doc.meta.companions.entries()) {
      if (companion.kind === "pdf" || companion.kind === "full-text") {
        if (companion.dest.kind === "unresolved" && !companion.dest.fallbackUrl) {
          actions.push(w.box(undefined, "span", "unresolved", [w.field(doc.meta.id, companion.name)]));
          w.warn(doc.meta.id, "UNRESOLVED_COMPANION", "The full text is unavailable.");
        } else {
          actions.push(labelControl(w, doc.meta.id, "command", companion.name, { type: "companion", entry }));
        }
      }
    }
    const title = doc.body.findIndex((node) => node.id === doc.meta.titleNode);
    children.splice(title + 1, 0, ...actions);
  }
  const root = w.box(undefined, "article", "document", children, language(doc));
  return w.finish(root);
}
